import { portalLink } from '../lib/links.js';
import { HttpError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { AuditEvent } from '../models/Admin.js';
import { Closure } from '../models/Closure.js';
import { Meeting } from '../models/Desk.js';
import { Invoice } from '../models/Invoice.js';
import { Retainer } from '../models/Retainer.js';
import { Quote } from '../models/Quote.js';
import { Invitation, Membership, Organization } from '../models/Team.js';
import { Onboarding, Project } from '../models/Work.js';
import { forgetUser } from './accounts.js';
import { deleteLogin, describeUsers, lockLogin } from './identity.js';
import { longDate } from './meetings.js';
import { notify } from './notify.js';
import { accountName, accountsOf } from './orgs.js';
import { proposalTitle } from './proposals.js';
import { notifyStaff } from './push.js';

/**
 * "Delete my account". For 30 days the person can change their mind. Then the account is locked for good: our own lock
 * (middleware/auth.ts) goes by the date, and Clerk is told to refuse the login (jobs/accountClosures.ts). Their login and
 * contact details are removed on day 80, inside the 90 days the Privacy Policy promises, with time left to retry.
 * Business records stay: projects, files, invoices, payments, contracts, meetings and support.
 */
const DAY = 864e5;
export const KEEP_DAYS = 30;
export const CLEAR_DAYS = 80;

export interface Blocker { kind: 'invoice' | 'project' | 'proposal' | 'plan' | 'meeting' | 'team'; count: number; names: string[] }

/** Open work that has to be settled first. Pitches and draft invoices aren't named: the client doesn't know about them. */
export async function blockers(id: string, now = new Date()): Promise<Blocker[]> {
  // Every organization they own, not only the one that goes with their login. The others are named, so they know where to look.
  const accounts = await accountsOf(id), all = await Promise.all(accounts.map((a) => blockersIn(a, now)));
  const names = await Promise.all(accounts.map((a) => (a === id ? '' : accountName(a))));
  const out = new Map<Blocker['kind'], Blocker>();
  all.forEach((list, n) => { for (const b of list) {
    const had = out.get(b.kind) ?? { kind: b.kind, count: 0, names: [] };
    out.set(b.kind, { kind: b.kind, count: had.count + b.count, names: [...had.names, ...b.names.map((x) => (names[n] ? `${x} (${names[n]})` : x))].slice(0, 5) });
  } });
  return [...out.values()];
}
async function blockersIn(id: string, now: Date): Promise<Blocker[]> {
  const [invoices, projects, proposals, plans, meetings, members] = await Promise.all([
    Invoice.find({ clerkUserId: id, status: 'issued' }).select('number').lean(),
    Project.find({ clerkUserId: id, status: { $nin: ['launched', 'declined', 'pitch', 'cancelled'] } }).select('name').lean(),
    Quote.find({ $or: [{ clerkUserId: id }, { clientId: id }], status: 'accepted' }), // agreed, and not a project yet
    Retainer.find({ clientId: id, status: 'active' }).select('title').lean(),
    Meeting.find({ clerkUserId: id, $or: [{ status: 'confirmed', startsAt: { $gt: now } }, { status: 'requested' }] }).select('title').lean(),
    Membership.find({ ownerId: id }).select('email').lean(),
  ]);
  const list: [Blocker['kind'], string[]][] = [
    ['invoice', invoices.map((i) => i.number)], ['project', projects.map((p) => p.name)], ['proposal', proposals.map(proposalTitle)], ['plan', plans.map((p) => p.title)],
    ['meeting', meetings.map((m) => m.title)], ['team', members.map((m) => m.email)],
  ];
  return list.filter(([, n]) => n.length).map(([kind, n]) => ({ kind, count: n.length, names: n.slice(0, 5) }));
}

const record = (id: string, action: string, summary: string, actorId = 'system') =>
  AuditEvent.create({ actorId, action, entity: 'account', entityId: id, summary: summary.slice(0, 300) })
    .catch((e) => logger.error({ source: 'audit', action, message: e instanceof Error ? e.message : String(e) }));
const day = (d: Date) => longDate(d, 'America/Jamaica');

/** Stops when something has to be settled before the account can close. */
export async function refuseIfOpen(id: string, now = new Date()) {
  const open = await blockers(id, now);
  if (open.length) throw new HttpError(409, 'open_work', 'Something on your account needs sorting out first.', open);
}

export async function schedule(id: string, now = new Date()) {
  const existing = await Closure.findOne({ clerkUserId: id });
  if (existing) return existing; // asked twice (two tabs, a double click): the first date stands
  await refuseIfOpen(id, now);
  const who = (await describeUsers([id]))[id];
  if (!who) throw new HttpError(503, 'unavailable', 'We couldn’t look up your account just now. Try again in a minute.');
  const answers = (await Onboarding.findOne({ clerkUserId: id }).select('answers').lean())?.answers as Record<string, string> | undefined;
  const org = answers?.org?.trim();
  const name = [who.name, org && org !== who.name ? org : ''].filter(Boolean).join(', ') || 'Former client';
  let c;
  try {
    c = await Closure.create({ clerkUserId: id, name: name.slice(0, 200), closesAt: new Date(now.getTime() + KEEP_DAYS * DAY), clearsAt: new Date(now.getTime() + CLEAR_DAYS * DAY) });
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e;
    return (await Closure.findOne({ clerkUserId: id }))!;
  }
  await record(id, 'account.close.request', `Asked to delete their account. Closes ${day(c.closesAt)}`, id);
  await notifyStaff({ title: `${name} asked to delete their account`, body: `It closes on ${day(c.closesAt)} unless they change their mind.`, url: `/(app)/client/${id}` });
  if (who.email) await notify({ to: who.email, template: 'account-closing', dedupeKey: `account-closing-${c.id}`, data: { close_date: day(c.closesAt), dashboard_url: portalLink() } });
  return c;
}

/** "Keep my account": only before the date. The filter means this and the lock can never both win. */
export async function cancel(id: string, now = new Date()) {
  const c = await Closure.findOneAndDelete({ clerkUserId: id, state: 'scheduled', closesAt: { $gt: now } });
  if (!c) return;
  await record(id, 'account.close.cancel', 'Kept their account', id);
  await notifyStaff({ title: `${c.name} is keeping their account`, url: `/(app)/client/${id}` });
}

/** Day 30. Our lock is already on by date; this ends their sessions, stops the login at Clerk, and says so once. */
async function lock(c: { id: string; clerkUserId: string; name: string }, now: Date) {
  const id = c.clerkUserId;
  await Closure.updateOne({ _id: c.id, state: 'scheduled' }, { $set: { state: 'closed' } });
  const email = (await describeUsers([id]))[id]?.email;
  await lockLogin(id);
  await Promise.all([Membership.deleteMany({ memberId: id }), Invitation.deleteMany({ ownerId: { $in: await accountsOf(id) } }), Organization.updateMany({ 'departments.memberIds': id }, { $pull: { 'departments.$[].memberIds': id } })]);
  const open = await blockers(id, now);
  await record(id, 'account.close', 'Account closed');
  await notifyStaff({
    title: `${c.name}’s account is closed`, url: `/(app)/client/${id}`,
    body: open.length ? `Still open: ${open.map((b) => `${b.names.join(', ')}`).join('; ')}. Sort these out with them directly.` : 'They can’t sign in any more. Their projects and invoices are kept.',
  });
  if (email) await notify({ to: email, template: 'account-closed', dedupeKey: `account-closed-${c.id}`, data: { event_date: day(now) } });
  await Closure.updateOne({ _id: c.id }, { $set: { lockedAt: now } });
}

/** Day 80. Every step can be repeated, so a run that stopped half way is finished by the next. */
async function clear(c: { id: string; clerkUserId: string }, now: Date) {
  const id = c.clerkUserId;
  await deleteLogin(id);
  await forgetUser(id);
  await Closure.updateOne({ _id: c.id }, { $set: { state: 'cleared', clearedAt: now } });
}

/** The job's work. One account failing doesn't hold up the others; the job then reports it and tries again next time. */
export async function runClosures(now = new Date()): Promise<string> {
  const done = { locked: 0, cleared: 0 };
  let failed = 0;
  const each = async (list: { id: string; clerkUserId: string; name: string }[], what: keyof typeof done, act: typeof lock) => {
    for (const c of list) {
      try { await act(c, now); done[what]++; }
      catch (e) { failed++; logger.error({ source: 'closure', step: what, id: c.clerkUserId, message: e instanceof Error ? e.message : String(e) }); }
    }
  };
  await each(await Closure.find({ state: { $in: ['scheduled', 'closed'] }, closesAt: { $lte: now }, lockedAt: { $exists: false } }).limit(100), 'locked', lock);
  await each(await Closure.find({ state: 'closed', clearsAt: { $lte: now }, lockedAt: { $exists: true } }).limit(100), 'cleared', clear);
  if (failed) throw new Error(`${failed} account${failed === 1 ? '' : 's'} could not be closed or cleared`);
  return done.locked + done.cleared ? `locked ${done.locked}; cleared ${done.cleared}` : '';
}
