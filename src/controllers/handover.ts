import type { RequestHandler } from 'express';
import { z } from 'zod';
import { HttpError, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { canSeeProject, isStaff, limitedProjects, ownerOf, scopeUserId } from '../lib/access.js';
import { Handover } from '../models/Handover.js';
import { isPrivate, Project } from '../models/Work.js';
import { handoverPublished } from '../services/clientUpdates.js';
import { mustBeOpen, removedIds } from '../services/projectRemoval.js';
import { putSchema } from '../schemas/handover.js';

/** Handlers for routes/handover.ts (wiring, paths and middleware live there). */
export const getHandover: RequestHandler = async (req, res, next) => {
  try {
    const all = isStaff(req) && typeof req.query.clientId !== 'string'; // staff see every project's handover
    const only = limitedProjects(req), gone = await removedIds(all ? undefined : scopeUserId(req));
    res.json({ data: await Handover.find({ ...(all ? {} : { clerkUserId: scopeUserId(req) }), projectId: { $nin: gone, ...(only ? { $in: only } : {}) } }).limit(200) });
  } catch (e) { next(e); }
};

/** One project's handover, or null while there is none. */
export const getByProjectId: RequestHandler = async (req, res, next) => {
  try {
    const p = await Project.findById(req.params.projectId).select('clerkUserId status removedAt purgeStartedAt').lean().catch(() => null);
    if (!p || p.purgeStartedAt || (!isStaff(req) && (p.removedAt || p.clerkUserId !== ownerOf(req) || isPrivate(p) || !canSeeProject(req, String(p._id))))) throw notFound('Project');
    res.json({ data: await Handover.findOne({ projectId: String(p._id) }) });
  } catch (e) { next(e); }
};

const changed = () => new HttpError(409, 'changed', 'This handover was changed since you opened it. Go back, open it again, and make your change there.');
// Staff write the whole record for a project; the owner is always the project's own client.
export const putByProjectId: RequestHandler = async (req, res, next) => {
  try {
    const { updatedAt, ...b } = putSchema.parse(req.body);
    const project = mustBeOpen(await Project.findById(req.params.projectId).catch(() => null));
    const prior = await Handover.findOne({ projectId: project.id }).select('liveUrl updatedAt').lean();
    // The client may have ticked something, or a colleague saved, since this copy was opened. Saving it would undo that.
    if (updatedAt !== undefined && (prior?.updatedAt?.getTime() ?? null) !== (updatedAt?.getTime() ?? null)) throw changed();
    const cleared = Object.entries(b).filter(([, v]) => v === null).map(([k]) => k);
    const set = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== null && v !== undefined));
    const doc = await Handover.findOneAndUpdate({ projectId: project.id, ...(updatedAt && prior ? { updatedAt: prior.updatedAt } : {}) }, { $set: { ...set, clerkUserId: project.clerkUserId }, ...(cleared.length ? { $unset: Object.fromEntries(cleared.map((k) => [k, 1])) } : {}) }, { upsert: true, returnDocument: 'after' })
      .catch((e) => { throw (e as { code?: number })?.code === 11000 ? changed() : e; }); // changed in between: nothing matched, and a second one can't exist
    if (doc.liveUrl && !prior?.liveUrl) await handoverPublished(project, doc.liveUrl);
    await audit(req, 'handover.update', project.id, `Handover for ${project.name} updated`);
    res.json({ data: doc });
  } catch (e) { next(e); }
};

// A client may tick or untick only the items that are theirs.
export const patchByProjectIdChecklistByIndex: RequestHandler = async (req, res, next) => {
  try {
    // The title is what they saw. The list may have been put in another order since, so it goes by that; older pages send none.
    const { done, title } = z.object({ done: z.boolean(), title: z.string().max(200).optional() }).parse(req.body);
    let i = Number(req.params.index);
    const h = await Handover.findOne({ projectId: req.params.projectId, clerkUserId: ownerOf(req) });
    if (!h || !canSeeProject(req, h.projectId) || (await removedIds(ownerOf(req))).includes(h.projectId) || !Number.isInteger(i)) throw notFound('Checklist item');
    if (title !== undefined && h.checklist[i]?.title !== title) {
      i = h.checklist.findIndex((c) => c.title === title);
      if (i < 0) throw new HttpError(409, 'changed', 'The checklist has changed. Refresh to see it.');
    }
    if (!h.checklist[i]) throw notFound('Checklist item');
    if (h.checklist[i].owner !== 'client') throw new HttpError(403, 'forbidden', 'Only the Hectyk team can update that item');
    const doc = await Handover.findOneAndUpdate({ _id: h._id, [`checklist.${i}.title`]: h.checklist[i].title }, { $set: { [`checklist.${i}.done`]: done } }, { returnDocument: 'after' });
    if (!doc) throw new HttpError(409, 'changed', 'The checklist has changed. Refresh to see it.');
    res.json({ data: doc });
  } catch (e) { next(e); }
};
