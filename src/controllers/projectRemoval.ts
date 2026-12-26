import type { RequestHandler } from 'express';
import { idParam } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { HttpError, notFound } from '../lib/errors.js';
import { Project } from '../models/Work.js';
import { day } from '../services/notify.js';
import { holdsOn, remove, restore } from '../services/projectRemoval.js';
import { clientsProject, shown } from './projectAsks.js';

/** Taking a cancelled project off the lists. The rules are in services/projectRemoval.ts. */
const after = { returnDocument: 'after' as const };

/** A client tidies their own list, for everyone on their account. Nothing is deleted, and staff still see it. */
const hide = (on: boolean): RequestHandler => async (req, res, next) => {
  try {
    const p = await clientsProject(req);
    if (on && p.status !== 'cancelled') throw new HttpError(409, 'invalid_state', 'Only a cancelled project can be removed from your list.');
    const done = await Project.findOneAndUpdate({ _id: p._id, clerkUserId: p.clerkUserId, removedAt: null, ...(on ? { status: 'cancelled' } : {}) },
      on ? { $set: { clientHiddenAt: p.clientHiddenAt ?? new Date() } } : { $unset: { clientHiddenAt: 1 } }, after);
    if (!done) throw new HttpError(409, 'changed', 'This project just changed. Reload the page to see where it stands.');
    if (!!p.clientHiddenAt !== on) await audit(req, on ? 'project.hide' : 'project.unhide', p.id, `The client ${on ? 'took' : 'put'} ${p.name} ${on ? 'off' : 'back on'} their list`);
    res.json({ data: shown(done) });
  } catch (e) { next(e); }
};
export const postHide = hide(true), deleteHide = hide(false);

// ---------- staff ----------

/** What is waiting to be deleted, soonest first, and what holds it up. */
export const getRemoved: RequestHandler = async (_req, res, next) => {
  try {
    const rows = await Project.find({ removedAt: { $ne: null }, purgeStartedAt: null }).sort({ removedAt: 1 }).limit(200);
    res.json({ data: await Promise.all(rows.map(async (p) => ({ ...p.toJSON(), holds: await holdsOn(p) }))) });
  } catch (e) { next(e); }
};

/** The same for one project, removed yet or not: shown before staff confirm. */
export const getHolds: RequestHandler = async (req, res, next) => {
  try {
    const p = await Project.findOne({ _id: idParam(req), purgeStartedAt: null }).select('clerkUserId').lean();
    if (!p) throw notFound('Project');
    res.json({ data: await holdsOn(p) });
  } catch (e) { next(e); }
};

export const postRemove: RequestHandler = async (req, res, next) => {
  try {
    const p = await Project.findOne({ _id: idParam(req), purgeStartedAt: null });
    if (!p) throw notFound('Project');
    if (p.status !== 'cancelled') throw new HttpError(409, 'invalid_state', 'Only a cancelled project can be removed. Cancel it first.');
    if (p.removedAt) return void res.json({ data: p }); // a double tap: the first date stands
    const done = await remove({ _id: p._id }, 'staff');
    if (!done) throw new HttpError(409, 'changed', 'This project just changed. Open it again first.');
    await audit(req, 'project.remove', p.id, `${p.name} removed. Deleted after ${day(done.get('deletesAt') as Date)}`);
    res.json({ data: done });
  } catch (e) { next(e); }
};

export const postRestore: RequestHandler = async (req, res, next) => {
  try {
    const id = idParam(req), done = await restore(id);
    if (!done) {
      const p = await Project.findOne({ _id: id, purgeStartedAt: null });
      if (!p) throw new HttpError(404, 'not_found', 'This project was already deleted, so it can’t be restored.');
      return void res.json({ data: p }); // it wasn't removed, or a colleague just restored it
    }
    await audit(req, 'project.restore', id, `${done.name} restored`);
    res.json({ data: done });
  } catch (e) { next(e); }
};
