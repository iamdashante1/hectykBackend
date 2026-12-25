import type { RequestHandler } from 'express';
import { z } from 'zod';
import { HttpError, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { canSeeProject, isStaff, limitedProjects, ownerOf, scopeUserId } from '../lib/access.js';
import { Handover } from '../models/Handover.js';
import { Project } from '../models/Work.js';
import { handoverPublished } from '../services/clientUpdates.js';
import { putSchema } from '../schemas/handover.js';

/** Handlers for routes/handover.ts (wiring, paths and middleware live there). */
export const getHandover: RequestHandler = async (req, res, next) => {
  try {
    const all = isStaff(req) && typeof req.query.clientId !== 'string'; // staff see every project's handover
    const only = limitedProjects(req);
    res.json({ data: await Handover.find(all ? {} : { clerkUserId: scopeUserId(req), ...(only ? { projectId: { $in: only } } : {}) }).limit(200) });
  } catch (e) { next(e); }
};

// Staff write the whole record for a project; the owner is always the project's own client.
export const putByProjectId: RequestHandler = async (req, res, next) => {
  try {
    const b = putSchema.parse(req.body);
    const project = await Project.findById(req.params.projectId).catch(() => null);
    if (!project) throw notFound('Project');
    const prior = await Handover.findOne({ projectId: project.id }).select('liveUrl').lean();
    const cleared = Object.entries(b).filter(([, v]) => v === null).map(([k]) => k);
    const set = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== null && v !== undefined));
    const doc = await Handover.findOneAndUpdate({ projectId: project.id }, { $set: { ...set, clerkUserId: project.clerkUserId }, ...(cleared.length ? { $unset: Object.fromEntries(cleared.map((k) => [k, 1])) } : {}) }, { upsert: true, returnDocument: 'after' });
    if (doc.liveUrl && !prior?.liveUrl) await handoverPublished(project, doc.liveUrl);
    await audit(req, 'handover.update', project.id, `Handover for ${project.name} updated`);
    res.json({ data: doc });
  } catch (e) { next(e); }
};

// A client may tick or untick only the items that are theirs.
export const patchByProjectIdChecklistByIndex: RequestHandler = async (req, res, next) => {
  try {
    const { done } = z.object({ done: z.boolean() }).parse(req.body);
    const i = Number(req.params.index);
    const h = await Handover.findOne({ projectId: req.params.projectId, clerkUserId: ownerOf(req) });
    if (!h || !canSeeProject(req, h.projectId) || !Number.isInteger(i) || !h.checklist[i]) throw notFound('Checklist item');
    if (h.checklist[i].owner !== 'client') throw new HttpError(403, 'forbidden', 'Only the Hectyk team can update that item');
    h.checklist[i].done = done;
    await h.save();
    res.json({ data: h });
  } catch (e) { next(e); }
};
