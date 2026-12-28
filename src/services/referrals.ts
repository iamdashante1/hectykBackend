import { randomInt } from 'node:crypto';
import type { ClientSession } from 'mongoose';
import { env } from '../config/env.js';
import { catalog } from '../catalog/index.js';
import { HttpError } from '../lib/errors.js';
import { isLocalClient, LOCAL_PREFIX, portalLink } from '../lib/links.js';
import { logger } from '../lib/logger.js';
import { Client, Task } from '../models/Admin.js';
import { Inquiry } from '../models/Inquiry.js';
import { Invoice } from '../models/Invoice.js';
import { Quote } from '../models/Quote.js';
import { Referral, ReferralLink, type ReferralDoc } from '../models/Referral.js';
import { Retainer } from '../models/Retainer.js';
import { Membership } from '../models/Team.js';
import { Project } from '../models/Work.js';
import { getTemplate } from '../email/templates.js';
import { isBanned } from './bans.js';
import { contactEmail, contactFirstName } from './clients.js';
import { flagOn } from './flags.js';
import { isNew, resolve, type Who } from './offers.js';
import { accountsOf, personOf } from './orgs.js';
import { day, notify } from './notify.js';
import { notifyStaff, pushNotification } from './push.js';

/**
 * Referrals. A client shares hectyk.com/r/<code>, or staff record who introduced someone. When that new client's project is paid in
 * full, the client who introduced them gets a free month: of their own plan if they have one, otherwise of Care. It applies by itself.
 * Nothing here is called from payments: jobs/referralRewards.ts reads where each one has got to. The website says the same: Terms, section 3.
 */
const DAY = 864e5, FREE_DAYS = catalog.referrals.careDays;
/** How long to wait for a plan that is agreed but not switched on yet, so the free month goes on it rather than on Care. */
const WAIT_FOR_PLAN = catalog.referrals.planWaitDays * DAY;

// ---------- the link ----------
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const newCode = () => Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
export const readReferralCode = (typed: unknown) => { const s = String(typed ?? '').toUpperCase().replace(/[^A-Z0-9]/g, ''); return s.length === 8 ? s : null; };

/** Current and past clients: something of theirs was agreed to, whether or not it is finished. */
export const mayRefer = async (account: string) => !!(await Project.exists({ clerkUserId: account, status: { $nin: ['requested', 'pitch', 'declined', 'cancelled'] } }));

/** Their link, made the first time it is asked for. Null when they can't refer anyone, or referrals are switched off. */
export async function linkFor(account: string): Promise<string | null> {
  if (!(await flagOn('referrals')) || (await isBanned({ account })) || !(await mayRefer(account))) return null;
  const had = await ReferralLink.findOne({ account }).sort({ createdAt: 1 }).lean();
  const code = had?.code ?? (await ReferralLink.create({ account, code: newCode() })).code;
  return `${env.APP_URL.replace(/\/$/, '')}/r/${code}`;
}
/** Whose link it is, while referrals are on and they may still refer. */
export async function referrerOf(typed: unknown): Promise<string | null> {
  const code = readReferralCode(typed);
  if (!code || !(await flagOn('referrals'))) return null;
  const l = await ReferralLink.findOne({ code }).lean();
  return l && !(await isBanned({ account: l.account })) && (await mayRefer(l.account)) ? l.account : null;
}

// ---------- somebody was introduced ----------
const no = (code: string, message: string) => new HttpError(409, code, message);

/** Whether they are the client who introduced them, or in the same organization. */
async function sameSide(referrer: string, { account, email }: { account?: string | null; email?: string | null }): Promise<'person' | 'organization' | null> {
  if (email && (await contactEmail(referrer))?.toLowerCase() === email) return 'person';
  const a = await personOf(referrer), theirs = await accountsOf(a);
  if (account) {
    const b = await personOf(account);
    if (a === b || (await Membership.exists({ $or: [{ memberId: a, ownerId: { $in: await accountsOf(b) } }, { memberId: b, ownerId: { $in: theirs } }] }))) return 'organization';
  }
  return email && (await Membership.exists({ ownerId: { $in: theirs }, email })) ? 'organization' : null;
}

/** Records it, or says why it doesn't count. */
export async function introduce(o: { referrer: string; via: 'link' | 'staff'; who?: Who; name?: string; inquiryId?: string }): Promise<ReferralDoc> {
  const them = o.who ? await resolve(o.who) : {}, { account, email } = them;
  if (!account && !email && !o.inquiryId) throw no('unknown_person', 'Say who was introduced');
  if (await isBanned({ account: o.referrer })) throw no('referrer_banned', 'The client who introduced them is banned');
  if (await isBanned(them)) throw no('person_banned', 'The person introduced is banned');
  const side = await sameSide(o.referrer, them);
  if (side) throw no('self_referral', side === 'person' ? 'That is the same person' : 'They are in the same organization');
  if ((account || email) && !(await isNew(them, new Date()))) throw no('not_new', 'They are already a client, so this doesn’t count as an introduction');
  const same = [...(account ? [{ account }] : []), ...(email ? [{ email }] : []), ...(o.inquiryId ? [{ inquiryId: o.inquiryId }] : [])];
  const taken = () => no('already_referred', 'Someone has already introduced them. The first one counts.');
  // One staff closed (a false claim, say) mustn't stand in the way of whoever really introduced them. It stays on record, without them.
  await Referral.updateMany({ $or: same, status: 'closed', byStaff: true }, { $unset: { account: 1, email: 1, inquiryId: 1 } });
  if (await Referral.exists({ $or: same })) throw taken();
  try { return await Referral.create({ referrer: o.referrer, via: o.via, account, email, name: o.name, inquiryId: o.inquiryId }); }
  catch (e) { if ((e as { code?: number }).code === 11000) throw taken(); throw e; }
}

/** From the link on a public form or a new account. Never throws: what they sent matters more than who sent them. */
export async function introducedByLink(typed: unknown, o: { who: Who; name?: string; inquiryId?: string }): Promise<boolean> {
  try {
    const referrer = await referrerOf(typed);
    if (!referrer) return false;
    await introduce({ ...o, referrer, via: 'link' });
    return true;
  } catch (e) {
    if (!(e instanceof HttpError)) logger.error({ source: 'referrals', message: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

// ---------- how far it has got ----------
/** The new client's proposals: by the accounts we know, and the address they gave. */
async function quotesOf(r: ReferralDoc) {
  if (!r.email && !r.account && r.inquiryId) r.email = (await Inquiry.findById(r.inquiryId).select('email').lean())?.email ?? undefined;
  const ids = new Set<string>();
  if (r.account) for (const id of isLocalClient(r.account) ? [r.account] : await accountsOf(await personOf(r.account))) ids.add(id);
  if (r.email) for (const c of await Client.find({ email: r.email }).select('linkedTo').lean()) { ids.add(`${LOCAL_PREFIX}${String(c._id)}`); if (c.linkedTo) ids.add(c.linkedTo); }
  const or = [...(ids.size ? [{ clerkUserId: { $in: [...ids] } }, { clientId: { $in: [...ids] } }] : []), ...(r.email ? [{ 'contact.email': r.email }] : [])];
  return or.length ? Quote.find({ $or: or }).select('status projectId clerkUserId clientId updatedAt versions acceptedVersion oneTimeTotal').sort({ createdAt: 1 }).lean() : [];
}

/** What the accepted proposal costs once, before any discount (Terms, section 3). */
const priceOf = (q: { versions?: { n: number; oneTimeTotal: number; discount?: number | null }[]; acceptedVersion?: number | null; oneTimeTotal: number }) => {
  const v = q.versions?.find((x) => x.n === q.acceptedVersion) ?? q.versions?.at(-1);
  return v ? v.oneTimeTotal + (v.discount ?? 0) : q.oneTimeTotal;
};
interface Progress { status: 'introduced' | 'signed' | 'earned' | 'closed'; quoteId?: string; reason?: string }
async function progress(r: ReferralDoc): Promise<Progress> {
  const quotes = await quotesOf(r), signed = quotes.filter((q) => q.status === 'accepted' || q.status === 'converted');
  let last: Progress | null = null;
  for (const q of signed) {
    if (priceOf(q) < catalog.referrals.minimum) continue; // too small to count; a later one still can
    const quoteId = String(q._id);
    // The same person can be on record twice, under two addresses. One project earns one month.
    if (await Referral.exists({ quoteId, _id: { $ne: r._id }, status: { $ne: 'closed' } })) continue;
    if (q.projectId && (await Project.exists({ _id: q.projectId, status: { $in: ['cancelled', 'declined'] } }))) { last = { status: 'closed', quoteId, reason: 'Their project was cancelled' }; continue; }
    const bills = await Invoice.find({ quoteId: q._id, stage: { $exists: true } }).select('stage status receiptDue').lean();
    if (bills.some((b) => b.status === 'refunded')) { last = { status: 'closed', quoteId, reason: 'Their payment was refunded' }; continue; }
    const owed = bills.filter((b) => b.status !== 'void');
    // The last payment itself has to be there: if it was cancelled and billed another way, staff mark it earned.
    const full = q.status === 'converted' && owed.some((b) => b.stage === 'final') && owed.every((b) => b.status === 'paid' && !b.receiptDue);
    // Checked again: they may have joined the same organization since, or used another address at first.
    if (full && (await sameSide(r.referrer, { account: q.clerkUserId || q.clientId || r.account, email: r.email }))) return { status: 'closed', quoteId, reason: 'Same person or organization as the client who introduced them' };
    return { status: full ? 'earned' : 'signed', quoteId };
  }
  if (last) return last;
  // One they turned down before they were introduced says nothing about this time.
  const since = quotes.filter((q) => q.status !== 'declined' || (q as { updatedAt?: Date }).updatedAt! >= (r.get('createdAt') as Date));
  return since.length && since.every((q) => q.status === 'declined') ? { status: 'closed', reason: 'Their proposal was declined' } : { status: 'introduced' };
}

/** Moves one on, or back. Leaves alone what was given, or decided by staff. Returns where it is now. */
export async function advance(r: ReferralDoc, now = new Date()): Promise<ReferralDoc['status']> {
  if (r.status === 'given' || r.byStaff) return r.status;
  const before = r.status, to = await progress(r);
  // An address learned since the last look.
  if (r.isModified('email')) await Referral.updateOne({ _id: r._id }, { $set: { email: r.email } }).catch((e) => { if ((e as { code?: number }).code !== 11000) throw e; });
  if (to.status === before) return before;
  const moved = await Referral.findOneAndUpdate({ _id: r._id, status: before, byStaff: { $ne: true } }, {
    $set: { status: to.status, ...(to.quoteId ? { quoteId: to.quoteId } : {}), ...(to.status === 'closed' ? { closedAt: now, closedReason: to.reason } : {}), ...(to.status === 'signed' || to.status === 'earned' ? { signedAt: r.signedAt ?? now } : {}), ...(to.status === 'earned' ? { earnedAt: now } : {}) },
    $unset: { ...(to.status !== 'closed' ? { closedAt: 1, closedReason: 1 } : {}), ...(to.status !== 'earned' ? { earnedAt: 1 } : {}) },
  }, { returnDocument: 'after' });
  if (!moved) return (await Referral.findById(r._id).select('status').lean())?.status ?? before;
  if (to.status === 'signed' && before === 'introduced' && !r.quiet) await tell(r.referrer, 'Someone you introduced has signed', 'You get a free month when their project is paid in full.');
  if (to.status === 'earned') await notifyStaff({ title: 'A client earned a free month', body: 'Someone they introduced has paid in full. It’s applied automatically.', url: '/(app)/referrals' });
  return to.status;
}

const tell = (account: string, title: string, body?: string) => pushNotification(account, { title, ...(body ? { body } : {}), url: '/portal/refer' }, undefined, account);

const monthOf = (period: string) => new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${period}-15T00:00:00Z`));
/** They're told once, whichever way it was given. The email is sent once its design has been approved and reaches this server. */
export async function tellReward(r: ReferralDoc) {
  const w = r.reward!, what = w.until ? `A free month of ${w.plan} has started. It ends on ${day(w.until)}, and you won’t be charged.` : `Your free month of ${w.plan} is ${monthOf(w.period!)}. You won’t be charged for it.`;
  await tell(r.referrer, 'Your free month is here', what);
  if (!getTemplate('referral-reward')) return;
  const [to, name] = await Promise.all([contactEmail(r.referrer), contactFirstName(r.referrer)]);
  if (to) await notify({ to, recipientId: r.referrer, template: 'referral-reward', dedupeKey: `referral-reward-${r.id}`, data: { client_name: name ?? 'there', reward_plan: w.plan, reward_detail: what, dashboard_url: portalLink('/refer', r.referrer) } });
}

// ---------- the free month ----------
type Line = { description: string; quantity: number; unitAmount: number; plan?: boolean | null };
/** Which line of a monthly plan is the plan itself, not hosting or an add-on beside it. -1 when that isn't certain. */
export function planLine(lines: Line[]): number {
  const marked = lines.findIndex((l) => l.plan);
  if (marked >= 0) return marked;
  const names = catalog.carePlans.map((p) => p.name.toLowerCase());
  const found = lines.flatMap((l, i) => (names.some((n) => l.description.toLowerCase().includes(`${n} care plan`)) ? [i] : []));
  return found.length === 1 ? found[0]! : -1;
}

/** "Grow", from "Grow care plan". A line staff named their own way stays as it is. */
const planName = (line: string) => catalog.carePlans.find((p) => line.toLowerCase().includes(`${p.name.toLowerCase()} care plan`))?.name ?? line;

/**
 * For the job that drafts a plan's invoices: takes one free month this client is owed, for this month. Asked again for the same month
 * (a run that stopped half way) it gives the same one back, never a second.
 */
export async function takeFreeMonth(plan: { id: string; clientId: string; lines: Line[] }, period: string, now = new Date()): Promise<{ referral: ReferralDoc; line: number } | null> {
  const had = await Referral.findOne({ 'reward.retainerId': plan.id, 'reward.period': period });
  const line = planLine(plan.lines);
  if (line < 0) return null;
  if (had) return { referral: had, line };
  if (await isBanned({ account: plan.clientId })) return null;
  const l = plan.lines[line]!;
  for (const r of await Referral.find({ referrer: plan.clientId, status: 'earned' }).sort({ earnedAt: 1 }).limit(20)) {
    if ((await advance(r, now)) !== 'earned') continue; // refunded or cancelled since
    const got = await Referral.findOneAndUpdate({ _id: r._id, status: 'earned' }, { $set: { status: 'given', givenAt: now, reward: { plan: planName(l.description), value: l.quantity * l.unitAmount, retainerId: plan.id, period } } }, { returnDocument: 'after' });
    if (got) return { referral: got, line };
  }
  return null;
}
/** The invoice it was on was cancelled: they're owed it again, on the next one. */
export const giveBack = (referralId: string) => Referral.updateOne({ _id: referralId, status: 'given' }, { $set: { status: 'earned' }, $unset: { reward: 1, givenAt: 1 } });

/** For someone without a monthly plan: a month of Care, once their website is live. Returns whether one was given. */
export async function giveCare(referrer: string, now = new Date()): Promise<boolean> {
  if (await isBanned({ account: referrer })) return false;
  const [owed] = await Referral.find({ referrer, status: 'earned' }).sort({ earnedAt: 1 }).limit(1);
  if (!owed) return false;
  const plans = await Retainer.find({ clientId: referrer, status: { $ne: 'ended' } }).lean();
  const active = plans.filter((p) => p.status === 'active');
  if (active.some((p) => planLine(p.lines) >= 0)) return false; // it goes on their next invoice
  if (active.length && !owed.noPlan) {
    // Something monthly, but we can't tell whether it is a plan. Asked once.
    const ask = await Referral.updateOne({ _id: owed._id, askedAt: { $exists: false } }, { $set: { askedAt: now } });
    if (ask.modifiedCount) await notifyStaff({ title: 'Which line is their plan?', body: 'A client is owed a free month, but it isn’t clear what to make free.', url: '/(app)/referrals' });
    return false;
  }
  if (plans.some((p) => p.status === 'paused' && !p.lastPeriod) && now.getTime() - (owed.earnedAt ?? now).getTime() < WAIT_FOR_PLAN) return false;
  if (await Referral.exists({ referrer, status: 'given', 'reward.until': { $gt: now } })) return false; // one month after another
  if (!(await Project.exists({ clerkUserId: referrer, status: 'launched' }))) return false;
  if ((await advance(owed, now)) !== 'earned') return false;
  const care = catalog.carePlans.find((p) => p.id === 'care')!, until = new Date(now.getTime() + FREE_DAYS * DAY);
  const got = await Referral.findOneAndUpdate({ _id: owed._id, status: 'earned' }, { $set: { status: 'given', givenAt: now, reward: { plan: care.name, value: care.fromMonthly * 100, from: now, until } } }, { returnDocument: 'after' });
  if (!got) return false;
  await Task.create({ title: `Free month of ${care.name}, for a referral`, notes: `Updates, backups and monitoring until ${day(until)}. Nothing is billed, and it ends by itself.`, clientId: referrer, dueAt: until, createdBy: 'system' });
  await tellReward(got);
  return true;
}

// ---------- records that move or go ----------
/** An account's records move to another id (handed over, or linked to a login). */
export async function moveReferrals(from: string, to: string, session?: ClientSession) {
  const o = session ? { session } : {};
  await ReferralLink.updateMany({ account: from }, { $set: { account: to } }, o);
  await Referral.updateMany({ referrer: from }, { $set: { referrer: to } }, o);
  const mine = await Referral.findOne({ account: from }, null, o);
  if (!mine) return;
  // Both sides introduced: the first one counts, unless the other has got further.
  const other = await Referral.findOne({ account: to }, null, o);
  if (!other) return void (await Referral.updateOne({ _id: mine._id }, { $set: { account: to } }, o));
  const settled = (r: ReferralDoc) => r.status === 'given' || r.status === 'earned';
  const drop = settled(mine) !== settled(other) ? (settled(mine) ? other : mine) : (mine.get('createdAt') as Date) <= (other.get('createdAt') as Date) ? other : mine;
  await Referral.deleteOne({ _id: drop._id }, o);
  if (drop === other) await Referral.updateOne({ _id: mine._id }, { $set: { account: to } }, o);
}

/** Someone deleted their account: their link stops, what they were owed goes, and how to reach them is taken off. */
export async function forgetReferrals(accounts: string[]) {
  const mine = { $in: accounts };
  await Promise.all([
    ReferralLink.deleteMany({ account: mine }),
    Referral.updateMany({ referrer: mine, status: { $in: ['introduced', 'signed', 'earned'] } }, { $set: { status: 'closed', closedAt: new Date(), closedReason: 'The client who introduced them closed their account', byStaff: true } }),
    Referral.updateMany({ account: mine }, { $unset: { email: 1, name: 1 } }),
  ]);
}

// ---------- what the client sees ----------
/** Never who they introduced: that person's business with us is their own. */
export const forReferrer = (r: ReferralDoc) => ({
  // The free month itself can't be hidden from them; the steps before it can, and so can one that fell through.
  id: r.id as string, at: r.get('createdAt') as Date, status: r.quiet && r.status !== 'given' ? 'introduced' : r.status,
  ...(r.reward ? { reward: { plan: r.reward.plan, period: r.reward.period ?? undefined, until: r.reward.until ?? undefined, ...(r.reward.seenAt ? {} : { unseen: true }) } } : {}),
});
