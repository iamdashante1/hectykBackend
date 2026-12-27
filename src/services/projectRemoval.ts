import { HttpError, notFound } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { AuditEvent, Contract, Expense, Task } from '../models/Admin.js';
import { Approval } from '../models/Approval.js';
import { FileAsset } from '../models/FileAsset.js';
import { Handover } from '../models/Handover.js';
import { Invoice } from '../models/Invoice.js';
import { Retainer } from '../models/Retainer.js';
import { Membership } from '../models/Team.js';
import { DeliveryItem, Project, REMOVE_AFTER_DAYS, RESTORE_DAYS } from '../models/Work.js';
import { cloudinary, cloudinaryConfigured } from './cloudinary.js';
import { day } from './notify.js';
import { notifyStaff, pushNotification } from './push.js';
import { pushToTeam } from './teamNotify.js';

/**
 * Removing a cancelled project. Staff do it by hand, or the job does it 90 days after it was cancelled. It leaves every list at
 * once and can be restored for 30 days; then its brief, files, designs, add-ons, handover and tasks are deleted.
 * What stays: money, proposals, contracts, monthly plans, expenses, the staff history, and a bare record of the project
 * (name, client, dates), so old invoices still make sense and services/offers.ts still knows they were a client.
 * A client can also take one off their own list (controllers/projectRemoval.ts): that never leads to deletion.
 */
const DAY = 864e5;
const ago = (now: Date, days: number) => new Date(now.getTime() - days * DAY);
const after = { returnDocument: 'after' as const };
type Found = { _id: unknown; clerkUserId: string };

export interface Hold { kind: 'invoice' | 'contract' | 'plan'; names: string[] }
/** What has to be settled before anything automatic happens. Invoices belong to the client, not to one project. */
export async function holdsOn(p: Found): Promise<Hold[]> {
  const projectId = String(p._id);
  const [invoices, contracts, plans] = await Promise.all([
    Invoice.find({ clerkUserId: p.clerkUserId, status: 'issued' }).select('number').limit(20).lean(),
    Contract.find({ projectId, status: 'sent' }).select('title').limit(20).lean(),
    Retainer.find({ projectId, status: 'active' }).select('title').limit(20).lean(),
  ]);
  const list: [Hold['kind'], string[]][] = [['invoice', invoices.map((i) => i.number)], ['contract', contracts.map((c) => c.title)], ['plan', plans.map((r) => r.title)]];
  return list.filter(([, names]) => names.length).map(([kind, names]) => ({ kind, names }));
}

/** For anything that changes a project: not found once it is being deleted, and refused while it is only removed. */
export function mustBeOpen<T>(found: T): NonNullable<T> {
  const p = found as { removedAt?: Date | null; purgeStartedAt?: Date | null } | null | undefined;
  if (!p || p.purgeStartedAt) throw notFound('Project');
  if (p.removedAt) throw new HttpError(409, 'removed', 'This project was removed. Restore it first.');
  return found as NonNullable<T>;
}
/** The same, for work on it: a cancelled project keeps its record as it ended. Handover, files and tasks stay open, to settle it. */
export function mustBeRunning<T>(found: T): NonNullable<T> {
  const p = mustBeOpen(found);
  if ((p as { status?: string }).status === 'cancelled') throw new HttpError(409, 'cancelled', 'This project is cancelled. Reopen it first.');
  return p;
}
/** An account's (or everyone's) removed projects, to leave what hangs off them out of lists. */
export const removedIds = async (clerkUserId?: string) =>
  (await Project.find({ removedAt: { $ne: null }, ...(clerkUserId ? { clerkUserId } : {}) }).select('_id').lean()).map((p) => String(p._id));

const record = (id: string, action: string, summary: string) =>
  AuditEvent.create({ actorId: 'system', action, entity: 'project', entityId: id, summary: summary.slice(0, 300) })
    .catch((e) => logger.error({ source: 'audit', action, message: e instanceof Error ? e.message : String(e) }));

async function tellClient(p: { id: string; clerkUserId: string }, n: { title: string; body: string; url: string }) {
  await pushNotification(p.clerkUserId, n);
  await pushToTeam(p.clerkUserId, n, undefined, { projectId: p.id });
}

/** Null when it changed since `match` was read: opened again, restored, or removed by someone else. */
export async function remove(match: Record<string, unknown>, by: 'staff' | 'auto', now = new Date()) {
  const p = await Project.findOneAndUpdate({ ...match, status: 'cancelled', removedAt: null }, { $set: { removedAt: now, removedBy: by } }, after);
  if (p) await tellClient(p, { title: `${p.name} was removed from your projects`, body: `It was cancelled. Its files are deleted after ${day(p.get('deletesAt') as Date)}, so download anything you want to keep.`, url: '/portal/files' });
  return p;
}

/** Until deletion starts. It also starts the 90 days again, or the job would remove it within the hour. */
export async function restore(id: string, now = new Date()) {
  const p = await Project.findOneAndUpdate({ _id: id, removedAt: { $ne: null }, purgeStartedAt: null }, { $set: { restoredAt: now }, $unset: { removedAt: 1, removedBy: 1 } }, after);
  if (p) await tellClient(p, { title: `${p.name} won’t be deleted`, body: 'We put it back, with its files.', url: `/portal/projects/${p.id}` });
  return p;
}

/** Deletes it for good. Every step can be repeated, so a run that stopped half way is finished by the next. */
async function purge(p: { _id: unknown; name: string }, now: Date) {
  const id = String(p._id);
  // A contract's document is evidence, and a receipt belongs to the accounts.
  const files = await FileAsset.find({ projectId: id }).select('publicId resourceType').lean();
  const ids = files.map((f) => String(f._id));
  const kept = new Set((await Promise.all([Contract, Expense].map((M) => (M as typeof Contract).find({ fileId: { $in: ids } }).select('fileId').lean()))).flat().map((x) => x.fileId));
  const going = files.filter((f) => !kept.has(String(f._id)));
  if (going.length && !cloudinaryConfigured) throw new Error('File storage is not configured');
  for (const f of going) {
    const r = (await cloudinary.uploader.destroy(f.publicId, { resource_type: f.resourceType, type: 'authenticated', invalidate: true })) as { result?: string };
    if (r.result !== 'ok' && r.result !== 'not found') throw new Error(`Storage kept a file: ${r.result ?? 'no answer'}`);
    await FileAsset.deleteOne({ _id: f._id });
  }
  await Promise.all([
    Approval.deleteMany({ projectId: p._id as never }), DeliveryItem.deleteMany({ projectId: p._id as never }), Handover.deleteMany({ projectId: id }), Task.deleteMany({ projectId: id }),
    Membership.updateMany({ projectIds: id }, { $pull: { projectIds: id } }),
  ]);
  await Project.updateOne({ _id: p._id as never }, {
    $set: { purgedAt: now, milestones: [] },
    $unset: { brief: 1, cancelReason: 1, ask: 1, askAnswer: 1, reviewAsk: 1, code: 1, pausedFrom: 1 },
  });
  await record(id, 'project.delete', `${p.name} deleted for good${going.length ? `, with ${going.length} file${going.length === 1 ? '' : 's'}` : ''}`);
}

/** The job's work. One project failing doesn't hold up the others; the job then reports it and tries again next time. */
export async function runRemovals(now = new Date()): Promise<string> {
  const removed: string[] = [], deleted: string[] = [];
  let failed = 0;
  const each = async (list: { _id: unknown }[], step: string, act: (p: never) => Promise<void>) => {
    for (const p of list) {
      try { await act(p as never); }
      catch (e) { failed++; logger.error({ source: 'project-removal', step, id: String(p._id), message: e instanceof Error ? e.message : String(e) }); }
    }
  };
  type P = Found & { name: string; cancelledAt?: Date | null; restoredAt?: Date | null; removedAt?: Date | null; purgeStartedAt?: Date | null };

  const old = ago(now, REMOVE_AFTER_DAYS);
  await each(await Project.find({ status: 'cancelled', removedAt: null, cancelledAt: { $lte: old }, $or: [{ restoredAt: null }, { restoredAt: { $lte: old } }] }).select('name clerkUserId cancelledAt restoredAt').lean(), 'remove', async (p: P) => {
    if ((await holdsOn(p)).length) return;
    // Named as it was read: opened again, or restored, a moment ago means it stays.
    const done = await remove({ _id: p._id, cancelledAt: p.cancelledAt, restoredAt: p.restoredAt ?? null }, 'auto', now);
    if (!done) return;
    removed.push(p.name);
    await record(done.id, 'project.remove', `${p.name} removed: cancelled ${REMOVE_AFTER_DAYS} days ago. Deleted after ${day(done.get('deletesAt') as Date)}`);
  });

  await each(await Project.find({ removedAt: { $ne: null, $lte: ago(now, RESTORE_DAYS) }, purgedAt: null }).select('name clerkUserId removedAt purgeStartedAt').lean(), 'delete', async (p: P) => {
    if (!p.purgeStartedAt) {
      if ((await holdsOn(p)).length) return;
      // From here it can't be restored, so nothing is ever put back half deleted.
      if (!(await Project.findOneAndUpdate({ _id: p._id as never, status: 'cancelled', removedAt: p.removedAt, purgeStartedAt: null }, { $set: { purgeStartedAt: now } }))) return;
    }
    await purge(p, now);
    deleted.push(p.name);
  });

  const names = (l: string[]) => `${l.slice(0, 5).join(', ')}${l.length > 5 ? ` and ${l.length - 5} more` : ''}`;
  if (removed.length || deleted.length) await notifyStaff({
    title: removed.length ? `Removed ${removed.length === 1 ? 'a cancelled project' : `${removed.length} cancelled projects`}` : `Deleted ${deleted.length === 1 ? 'a cancelled project' : `${deleted.length} cancelled projects`}`,
    body: [removed.length && `Removed: ${names(removed)}. You can restore ${removed.length === 1 ? 'it' : 'them'} for ${RESTORE_DAYS} days.`, deleted.length && `Deleted for good: ${names(deleted)}.`].filter(Boolean).join(' '),
    url: '/(app)/(tabs)/projects',
  });
  if (failed) throw new Error(`${failed} project${failed === 1 ? '' : 's'} could not be removed or deleted`);
  return removed.length || deleted.length ? `removed ${removed.length}; deleted ${deleted.length}` : '';
}
