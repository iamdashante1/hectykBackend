import type { Request, RequestHandler } from 'express';
import { z } from 'zod';
import { canSeeProject, idParam, isStaff, objectId, ownerOf } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { HttpError, forbidden, notFound } from '../lib/errors.js';
import { portalLink } from '../lib/links.js';
import { Approval } from '../models/Approval.js';
import { Invoice } from '../models/Invoice.js';
import { Retainer } from '../models/Retainer.js';
import { ASK_KINDS, CLIENT_SEES, DeliveryItem, PROJECT_STATUSES, Project } from '../models/Work.js';
import { contactEmail } from '../services/clients.js';
import { projectStatusChanged } from '../services/clientUpdates.js';
import { describeUsers } from '../services/identity.js';
import { mustBeOpen } from '../services/projectRemoval.js';
import { day, notify } from '../services/notify.js';
import { notifyStaff, pushNotification } from '../services/push.js';
import { emailTeam, pushToTeam } from '../services/teamNotify.js';
import { teamEvent } from '../services/teamEvents.js';

/**
 * A client asks to cancel, pause or resume a project; staff answer. A brief we haven't accepted is cancelled at once.
 * Every write names the status (or the ask) it was decided on, so two people acting at once can't leave a mix.
 * Money is never touched here: what is owed (Terms, "Cancelling or ending a project") is settled by staff.
 */
type Status = (typeof PROJECT_STATUSES)[number];
type Kind = (typeof ASK_KINDS)[number];
export const WORKING: readonly string[] = ['onboarding', 'design', 'build', 'review'];
/** The statuses in which each thing can be asked, and accepted. */
export const ALLOWED: Record<Kind, readonly string[]> = { cancel: ['requested', ...WORKING, 'paused'], pause: WORKING, resume: ['paused'] };
const NOT_NOW: Record<Kind, string> = { cancel: 'This project can’t be cancelled any more.', pause: 'Only a project we’re working on can be paused.', resume: 'This project isn’t paused.' };
const DO: Record<Kind, string> = { cancel: 'cancel', pause: 'pause', resume: 'resume' };

const words = (max: number) => z.string().trim().max(max);
const askBody = z.object({ kind: z.enum(ASK_KINDS), reason: words(2000).default('') }).strict()
  .refine((b) => b.kind !== 'cancel' || b.reason.length >= 3, { path: ['reason'], message: 'Tell us why, in a few words' });
const answerBody = z.discriminatedUnion('decision', [
  z.object({ askId: objectId, decision: z.literal('accept') }).strict(),
  z.object({ askId: objectId, decision: z.literal('decline'), note: words(1000).min(3) }).strict(),
]);

/** The account's owner, or a team admin they chose: the same people who approve designs. */
export async function clientsProject(req: Request) {
  const p = await Project.findOne({ _id: idParam(req), clerkUserId: ownerOf(req), ...CLIENT_SEES, removedAt: null });
  if (!p || isStaff(req) || !canSeeProject(req, p.id)) throw notFound('Project');
  if (req.principal!.orgRole === 'member' && !req.principal!.teamAdmin) throw forbidden('Only the organization’s owner or an admin can do this');
  return p;
}
export const shown = <T extends { code?: string | null }>(p: T) => { p.code = undefined; return p; }; // the ID is for staff to pass on
const after = { returnDocument: 'after' as const };

/** Everyone on the account hears about it, except the person who did it. */
async function tellClient(p: { id: string; clerkUserId: string }, note: { title: string; body?: string }, except?: string) {
  const n = { ...note, title: note.title.slice(0, 200), url: `/portal/projects/${p.id}` };
  if (p.clerkUserId !== except) await pushNotification(p.clerkUserId, n);
  await pushToTeam(p.clerkUserId, n, undefined, { projectId: p.id });
}

/** The same people, by email. */
async function emailClient(p: { id: string; name: string; clerkUserId: string }, template: 'project-request' | 'project-cancelled', key: string, data: Record<string, string>) {
  const mail = { template, dedupeKey: key, data: { project_name: p.name, project_url: portalLink(`/projects/${p.id}`, p.clerkUserId), ...data } };
  const to = await contactEmail(p.clerkUserId);
  if (to) await notify({ to, recipientId: p.clerkUserId, ...mail });
  await emailTeam({ ownerId: p.clerkUserId, ...mail, projectId: p.id, alreadySent: [to] });
}
const emailCancelled = (p: Parameters<typeof emailClient>[0] & { cancelledAt?: Date | null }) => {
  const at = p.cancelledAt ?? new Date();
  return emailClient(p, 'project-cancelled', `project-cancelled-${p.id}-${at.getTime()}`, { cancel_date: day(at) });
};

/** Ends it, if it is still as it was read. Designs waiting for an answer are taken back, private links included. */
async function cancel(match: Record<string, unknown>, from: Status, reason: string, answered = false) {
  const at = new Date();
  const p = await Project.findOneAndUpdate({ ...match, status: from }, {
    $set: { status: 'cancelled', cancelledFrom: from, cancelledAt: at, ...(reason ? { cancelReason: reason } : {}), ...(answered ? { askAnswer: { kind: 'cancel', accepted: true, at } } : {}) },
    $unset: { ask: 1, pausedFrom: 1, ...(answered ? {} : { askAnswer: 1 }) },
  }, after);
  if (p) await Approval.updateMany({ projectId: p._id, status: 'pending' }, { $set: { status: 'withdrawn' } });
  return p;
}

export const postAsk: RequestHandler = async (req, res, next) => {
  try {
    const b = askBody.parse(req.body), p = await clientsProject(req), me = req.principal!.clerkUserId;
    if (!ALLOWED[b.kind].includes(p.status)) throw new HttpError(409, 'invalid_state', NOT_NOW[b.kind]);
    const account = p.clerkUserId, url = `/(app)/project/${p.id}`;

    if (p.status === 'requested') {
      const done = await cancel({ _id: p._id, clerkUserId: account }, 'requested', b.reason);
      if (!done) throw new HttpError(409, 'changed', 'We just answered this request. Reload the page to see where it stands.');
      await audit(req, 'project.withdraw', p.id, `The client took back their request for ${p.name}: ${b.reason}`);
      await teamEvent(req, account, { kind: 'project_request', summary: `Cancelled the request for ${p.name}`, projectId: p.id, url: `/portal/projects/${p.id}` });
      await notifyStaff({ title: `Request cancelled: ${p.name}`.slice(0, 200), body: b.reason.slice(0, 200), url });
      return void res.json({ data: shown(done) });
    }

    const who = (await describeUsers([me]).catch(() => ({}) as Awaited<ReturnType<typeof describeUsers>>))[me];
    const name = (who?.name || who?.email || 'The client').slice(0, 200);
    // One at a time, but asking to cancel replaces asking to pause or resume.
    const free: Record<string, unknown> = b.kind === 'cancel' ? { 'ask.kind': { $ne: 'cancel' } } : { ask: { $exists: false } };
    const saved = await Project.findOneAndUpdate({ _id: p._id, clerkUserId: account, status: p.status, ...free },
      { $set: { ask: { kind: b.kind, reason: b.reason || undefined, at: new Date(), by: me, name } }, $unset: { askAnswer: 1 } }, after);
    if (!saved) throw new HttpError(409, 'already_asked', 'There’s already a request waiting for our answer. Reload the page to see it.');
    await audit(req, 'project.ask', p.id, `${name} asked to ${DO[b.kind]} ${p.name}${b.reason ? `: ${b.reason}` : ''}`);
    await teamEvent(req, account, { kind: 'project_request', summary: `Asked to ${DO[b.kind]} ${p.name}`, projectId: p.id, url: `/portal/projects/${p.id}` });
    if (me !== account) await pushNotification(account, { title: `${name} asked us to ${DO[b.kind]} ${p.name}`.slice(0, 200), url: `/portal/projects/${p.id}` });
    await notifyStaff({ title: `Asked to ${DO[b.kind]}: ${p.name}`.slice(0, 200), body: `${name}${b.reason ? `: ${b.reason.slice(0, 200)}` : ''}`, url });
    // Their written record of what they asked. (A brief taken back at once gets none: nothing had started.)
    const ask = saved.ask as unknown as { _id: unknown; at: Date };
    await emailClient(saved, 'project-request', `project-request-${String(ask._id)}`, { ask_action: DO[b.kind], ask_date: day(ask.at), ask_reason: b.reason });
    res.status(201).json({ data: shown(saved) });
  } catch (e) { next(e); }
};

/** They changed their mind before we answered. */
export const deleteAsk: RequestHandler = async (req, res, next) => {
  try {
    const p = await clientsProject(req);
    const was = await Project.findOneAndUpdate({ _id: p._id, clerkUserId: p.clerkUserId, ask: { $exists: true } }, { $unset: { ask: 1 } }, { returnDocument: 'before' });
    if (!was?.ask) throw new HttpError(409, 'already_answered', 'There’s nothing waiting any more. Reload the page to see where it stands.');
    await audit(req, 'project.ask.withdraw', p.id, `The client no longer wants to ${DO[was.ask.kind]} ${p.name}`);
    await teamEvent(req, p.clerkUserId, { kind: 'project_request', summary: `Took back the request to ${DO[was.ask.kind]} ${p.name}`, projectId: p.id, url: `/portal/projects/${p.id}` });
    await notifyStaff({ title: `Changed their mind: ${p.name}`.slice(0, 200), body: `They no longer want to ${DO[was.ask.kind]} it.`, url: `/(app)/project/${p.id}` });
    res.json({ data: shown((await Project.findById(p._id))!) });
  } catch (e) { next(e); }
};

// ---------- staff ----------

/** What is still open around a project, to settle by hand when it is cancelled. Invoices belong to the client, not to one project. */
export const getOpenWork: RequestHandler = async (req, res, next) => {
  try {
    const p = await Project.findOne({ _id: idParam(req), purgeStartedAt: null }).select('clerkUserId').lean();
    if (!p) throw notFound('Project');
    const [invoices, plans, addons] = await Promise.all([
      Invoice.find({ clerkUserId: p.clerkUserId, status: { $in: ['draft', 'issued'] } }).select('number status total currency').sort({ createdAt: -1 }).limit(20).lean(),
      Retainer.find({ clientId: p.clerkUserId, status: { $ne: 'ended' }, $or: [{ projectId: String(p._id) }, { projectId: { $exists: false } }] }).select('title status').limit(20).lean(),
      DeliveryItem.find({ projectId: p._id, status: { $ne: 'delivered' } }).select('name status').limit(50).lean(),
    ]);
    res.json({ data: { invoices, plans, addons } });
  } catch (e) { next(e); }
};

const GONE = () => new HttpError(409, 'changed', 'This request just changed or was taken back. Open the project again.');

export const postAnswer: RequestHandler = async (req, res, next) => {
  try {
    const b = answerBody.parse(req.body);
    const p = mustBeOpen(await Project.findById(idParam(req)));
    if (!p.ask || String((p.ask as unknown as { _id: unknown })._id) !== b.askId) throw GONE();
    const { kind, reason } = p.ask, from = p.status, match: Record<string, unknown> = { _id: p._id, 'ask._id': b.askId };

    if (b.decision === 'decline') {
      const done = await Project.findOneAndUpdate(match, { $set: { askAnswer: { kind, accepted: false, note: b.note, at: new Date() } }, $unset: { ask: 1 } }, after);
      if (!done) throw GONE();
      await audit(req, 'project.ask.decline', p.id, `Didn’t ${DO[kind]} ${p.name}: ${b.note}`);
      await tellClient(p, { title: `About your request to ${DO[kind]} ${p.name}`, body: b.note.slice(0, 200) });
      return void res.json({ data: done });
    }

    if (!ALLOWED[kind].includes(from)) throw new HttpError(409, 'invalid_state', NOT_NOW[kind]);
    if (kind === 'cancel') {
      const done = await cancel(match, from, reason ?? '', true);
      if (!done) throw GONE();
      await audit(req, 'project.cancel', p.id, `${p.name} cancelled, as the client asked`);
      await tellClient(p, { title: `${p.name} is cancelled`, body: 'As you asked. We’ll be in touch about anything still to settle.' });
      await emailCancelled(done);
      return void res.json({ data: done });
    }
    const to = kind === 'pause' ? 'paused' : (p.pausedFrom ?? 'onboarding');
    const done = await Project.findOneAndUpdate({ ...match, status: from }, {
      $set: { status: to, askAnswer: { kind, accepted: true, at: new Date() }, ...(kind === 'pause' ? { pausedFrom: from } : {}) },
      $unset: { ask: 1, ...(kind === 'resume' ? { pausedFrom: 1 } : {}) },
    }, after);
    if (!done) throw GONE();
    await audit(req, 'project.update', p.id, `${p.name} ${kind === 'pause' ? 'paused' : 'resumed'}, as the client asked`);
    await projectStatusChanged(done, from, to);
    res.json({ data: done });
  } catch (e) { next(e); }
};

/** Staff cancel it themselves: the client asked by email, has no account, or we are ending it (Terms). */
export const postCancel: RequestHandler = async (req, res, next) => {
  try {
    const { reason } = z.object({ reason: words(1000).min(3) }).strict().parse(req.body);
    const p = mustBeOpen(await Project.findById(idParam(req)));
    if (p.status === 'requested' || !ALLOWED.cancel.includes(p.status)) throw new HttpError(409, 'invalid_state', p.status === 'requested' ? 'Turn the request down instead.' : NOT_NOW.cancel);
    const done = await cancel({ _id: p._id }, p.status, reason);
    if (!done) throw new HttpError(409, 'changed', 'This project just changed. Open it again first.');
    await audit(req, 'project.cancel', p.id, `${p.name} cancelled: ${reason}`);
    await tellClient(p, { title: `${p.name} is cancelled`, body: 'We’ll be in touch about anything still to settle.' });
    await emailCancelled(done);
    res.json({ data: done });
  } catch (e) { next(e); }
};
