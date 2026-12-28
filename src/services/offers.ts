import type { ClientSession } from 'mongoose';
import { catalog } from '../catalog/index.js';
import { startOfDay } from '../lib/dates.js';
import { HttpError } from '../lib/errors.js';
import { isLocalClient, LOCAL_PREFIX } from '../lib/links.js';
import { logger } from '../lib/logger.js';
import { Client } from '../models/Admin.js';
import { type HoldDoc, type HOLD_SOURCES, Offer, OfferHold, type OfferDoc } from '../models/Offer.js';
import { Quote, type QuoteDoc } from '../models/Quote.js';
import { Project } from '../models/Work.js';
import { flagOn } from './flags.js';
import { getUserEmail, hasVerifiedEmail } from './identity.js';
import { accountsOf, homeAccount, personOf } from './orgs.js';

/**
 * Promos. While one runs, a new client who engages (enquiry, quote, brief, meeting, onboarding, a project or proposal from us) keeps its
 * discount for `holdMonths` from the first time, or until the promo ends if that is later. It comes off the tier price of one
 * proposal, accepted by the held date. The website states the same rules: Terms, section 3.
 */
type Source = (typeof HOLD_SOURCES)[number];
/** `email` is only for someone without an account, or a client staff picked. An account's own address is looked up, never taken from a request. */
export interface Who { account?: string | null; email?: string | null }

const DAY = 864e5, JAMAICA = 5 * 36e5;
/** The last moment of the day that is `months` calendar months on, in Jamaica. 31 December + 2 is the last day of February. */
export function monthsOn(from: Date, months: number): Date {
  const d = new Date(from.getTime() - JAMAICA), y = d.getUTCFullYear(), m = d.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay)) + JAMAICA + DAY - 1);
}
const heldUntil = (o: OfferDoc, at: Date) => new Date(Math.max(monthsOn(at, o.holdMonths).getTime(), o.endsAt.getTime() - 1));

export const offerAt = (at: Date) => Offer.findOne({ startsAt: { $lte: at }, endsAt: { $gt: at } });
/** The promo running now. None while Promotions is switched off in the app; what people already hold still counts. */
export const currentOffer = async (now = new Date()) => ((await flagOn('promotions')) ? offerAt(now) : null);
/** Running and still to come, for the website. */
export const publicOffers = async (now = new Date()) => ((await flagOn('promotions'))
  ? (await Offer.find({ endsAt: { $gt: now } }).sort({ startsAt: 1 })).map((o) => ({ id: o.id as string, name: o.name, amount: o.amount, startsAt: o.startsAt, endsAt: o.endsAt, holdMonths: o.holdMonths }))
  : []);

/** The account (a team member's is the owner's) and an address that is certainly theirs. */
export async function resolve(who: Who): Promise<{ account?: string; email?: string }> {
  if (!who.account) return { email: who.email?.trim().toLowerCase() || undefined };
  if (isLocalClient(who.account)) {
    const c = await Client.findById(who.account.slice(LOCAL_PREFIX.length)).select('email linkedTo').lean();
    if (c?.linkedTo) return resolve({ account: c.linkedTo });
    return { account: who.account, email: c?.email?.toLowerCase() || undefined };
  }
  const account = await homeAccount(who.account);
  const email = (await getUserEmail(account))?.toLowerCase();
  return { account, email: email && (await hasVerifiedEmail(account, email)) ? email : undefined };
}

/** Promos are for new clients: nothing agreed before, and no project of theirs from before they engaged. `except`: the proposal being looked at. */
export async function isNew({ account, email }: { account?: string; email?: string }, since: Date, except?: string): Promise<boolean> {
  // Starting another organization doesn't make someone a new client again.
  const ids = account ? await accountsOf(await personOf(account)) : [];
  const mine = [...(account ? [{ clerkUserId: { $in: ids } }, { clientId: { $in: ids } }] : []), ...(email ? [{ 'contact.email': email }] : [])];
  if (!mine.length) return false;
  if (email) for (const c of await Client.find({ email }).select('linkedTo').lean()) ids.push(`${LOCAL_PREFIX}${String(c._id)}`, ...(c.linkedTo ? [c.linkedTo] : []));
  const [agreed, worked] = await Promise.all([
    Quote.exists({ $or: mine, status: { $in: ['accepted', 'converted'] }, ...(except ? { _id: { $ne: except } } : {}) }),
    ids.length ? Project.exists({ clerkUserId: { $in: ids }, $or: [{ status: 'launched' }, { status: { $nin: ['requested', 'pitch', 'declined'] }, cancelledFrom: { $ne: 'requested' }, createdAt: { $lt: since } }] }) : null,
  ]);
  return !agreed && !worked;
}

/** Their hold on one promo, or on any. An enquiry's hold is found by its email until an account proves the address is its own. */
const holdsOf = ({ account, email }: { account?: string; email?: string }, more: Record<string, unknown> = {}) => {
  const or = [...(account ? [{ clerkUserId: account }] : []), ...(email ? [account ? { email, clerkUserId: { $exists: false } } : { email }] : [])];
  return or.length ? OfferHold.find({ $or: or, ...more }).sort({ engagedAt: 1 }) : Promise.resolve([] as HoldDoc[]);
};

/** Puts the holds an account's own email earned before it existed on the account. The first one counts; a later copy goes. */
async function gather(who: { account?: string; email?: string }, holds: HoldDoc[]): Promise<HoldDoc[]> {
  if (!who.account) return holds;
  const kept: HoldDoc[] = [];
  for (const h of holds) {
    const twin = kept.find((k) => String(k.offerId) === String(h.offerId));
    if (twin && !h.usedAt) { await OfferHold.deleteOne({ _id: h._id, usedAt: { $exists: false } }); continue; }
    if (twin) { await OfferHold.deleteOne({ _id: twin._id, usedAt: { $exists: false } }); kept.splice(kept.indexOf(twin), 1); }
    kept.push(h);
  }
  for (const h of kept) if (!h.clerkUserId) { h.clerkUserId = who.account; await h.save(); }
  return kept;
}

async function engage(who: Who, source: Source, at: Date, offer: OfferDoc | null): Promise<HoldDoc | null> {
  if (!offer) return null;
  const me = await resolve(who);
  if (!me.account && !me.email) return null;
  const mine = async () => (await gather(me, await holdsOf(me, { offerId: offer._id })))[0] ?? null;
  const had = await mine();
  if (had) return had; // the first time counts
  if (!(await isNew(me, at))) return null;
  try {
    return await OfferHold.create({ offerId: offer._id, name: offer.name, amount: offer.amount, clerkUserId: me.account, email: me.email, source, engagedAt: at, heldUntil: heldUntil(offer, at) });
  } catch (e) {
    if ((e as { code?: number })?.code === 11000) return mine(); // two at once
    throw e;
  }
}

/** Somebody engaged: keeps the running promo for them. Never throws: what they sent matters more than the discount. */
export async function recordEngagement(who: Who, source: Source, at = new Date()): Promise<HoldDoc | null> {
  try { return await engage(who, source, at, await currentOffer(at)); } catch (e) {
    logger.error({ source: 'offers', message: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

export interface Entitled { name: string; amount: number; until: Date; held: boolean; engagedAt?: Date }
/** What comes off this person's next proposal: what they hold, or the promo running now if that is more. Null when they aren't entitled to one. */
export async function eligibleOffer(who: Who, { except, now = new Date() }: { except?: string; now?: Date } = {}): Promise<Entitled | null> {
  const me = await resolve(who);
  const holds = await gather(me, await holdsOf(me));
  const best = holds.filter((h) => (!h.usedAt || (except && h.quoteId === except)) && h.heldUntil >= now).sort((a, b) => b.amount - a.amount)[0];
  const offer = await currentOffer(now);
  const better = !!offer && !holds.some((h) => String(h.offerId) === offer.id) && (!best || offer.amount > best.amount) && (await isNew(me, now, except));
  if (offer && better) return { name: offer.name, amount: offer.amount, until: new Date(offer.endsAt.getTime() - 1), held: false };
  return best && (await isNew(me, best.engagedAt, except)) ? { name: best.name, amount: best.amount, until: best.heldUntil, held: true, engagedAt: best.engagedAt } : null;
}

/** The promo as a proposal carries it. A proposal from us counts as engaging, so there is always a hold behind it. */
export interface VersionOffer { holdId: string; name: string; until: Date }
export async function offerForProposal(who: Who, tierId: string, except?: string): Promise<{ offer: VersionOffer; discount: number }> {
  const price = catalog.tiers.find((t) => t.id === tierId)?.price;
  if (!price) throw new HttpError(422, 'offer_tier', 'Promos come off a website package with a set price. This one is priced by proposal.');
  if (!(await eligibleOffer(who, { except }))) throw new HttpError(422, 'offer_unavailable', 'This client has no promo to use: it ended, was used, or they’re already a client.');
  await engage(who, 'proposal', new Date(), await currentOffer());
  const me = await resolve(who), now = new Date();
  const h = (await holdsOf(me)).filter((x) => (!x.usedAt || (except && x.quoteId === except)) && x.heldUntil >= now).sort((a, b) => b.amount - a.amount)[0];
  if (!h) throw new HttpError(409, 'offer_unavailable', 'That promo just ended. Check the price again.');
  return { offer: { holdId: h.id, name: h.name, until: h.heldUntil }, discount: Math.min(h.amount, price) };
}

export const quoteOwner = (q: Pick<QuoteDoc, 'clerkUserId' | 'clientId' | 'contact'>): Who => ({ account: q.clerkUserId || q.clientId, email: q.contact?.email });

/** Uses the hold up on this proposal. False when another proposal already did. */
export async function useHold(holdId: string | null | undefined, quoteId: string): Promise<boolean> {
  if (!holdId) return true;
  return !!(await OfferHold.findOneAndUpdate({ _id: holdId, $or: [{ usedAt: { $exists: false } }, { quoteId }] }, { $set: { usedAt: new Date(), quoteId } }));
}
/** The proposal it was used on fell through: they can still use it until the held date. */
export const releaseHold = (quoteId: string) => OfferHold.updateMany({ quoteId }, { $unset: { usedAt: 1, quoteId: 1 } });

/** An account's records move to another id (handed over, or linked to a login). The one engaged first stays; a used one always does. */
export async function moveHolds(from: string, to: string, session?: ClientSession) {
  const o = session ? { session } : {};
  for (const h of await OfferHold.find({ clerkUserId: from }, null, o)) {
    const other = await OfferHold.findOne({ clerkUserId: to, offerId: h.offerId }, null, o);
    if (other) {
      const keepOther = !!other.usedAt || (!h.usedAt && other.engagedAt <= h.engagedAt);
      await OfferHold.deleteOne({ _id: keepOther ? h._id : other._id }, o);
      if (keepOther) continue;
    }
    await OfferHold.updateOne({ _id: h._id }, { $set: { clerkUserId: to } }, o);
  }
}

/** The promo now runs longer: nobody who has it loses it before it ends. Never brings a date forward. */
export const extendHolds = (o: OfferDoc) => {
  const last = new Date(o.endsAt.getTime() - 1);
  return OfferHold.updateMany({ offerId: o._id, usedAt: { $exists: false }, heldUntil: { $lt: last } }, { $set: { heldUntil: last } });
};

// ---------- staff ----------

/** YYYY-MM-DD, a day in Jamaica, as the moment it starts. */
export const dayStart = (ymd: string) => new Date(Date.parse(`${ymd}T00:00:00Z`) + JAMAICA);
export const dayAfter = (ymd: string) => new Date(dayStart(ymd).getTime() + DAY);
export const today = (now = new Date()) => startOfDay(now);

export async function refuseOverlap(startsAt: Date, endsAt: Date, except?: string) {
  if (endsAt <= startsAt) throw new HttpError(422, 'invalid_dates', 'The last day can’t be before the first');
  const clash = await Offer.findOne({ startsAt: { $lt: endsAt }, endsAt: { $gt: startsAt }, ...(except ? { _id: { $ne: except } } : {}) });
  if (clash) throw new HttpError(409, 'overlap', `“${clash.name}” runs during those dates. Only one promo can run at a time.`);
}

// ---------- moving the launch offer over (scripts/launchOffer.ts) ----------

const LAUNCH = { name: 'Launch offer', amount: 5000, startsAt: new Date('2026-11-15T05:00:00Z'), endsAt: new Date('2027-02-01T05:00:00Z'), holdMonths: 2 };
/**
 * Adds the offer the website used to have written into it, and keeps it for everyone who already engaged since it began.
 * Without `save` it only says what it would do. Safe to run again: whoever has it already is left alone.
 */
export async function moveLaunchOffer(save: boolean, skip: (who: Who) => Promise<boolean> = async () => false) {
  const { Inquiry } = await import('../models/Inquiry.js');
  const { Meeting } = await import('../models/Desk.js');
  const { Onboarding } = await import('../models/Work.js');
  const existing = await Offer.findOne({ name: LAUNCH.name, startsAt: LAUNCH.startsAt });
  const offer = existing ?? new Offer(LAUNCH);
  if (!existing) { await refuseOverlap(LAUNCH.startsAt, LAUNCH.endsAt); if (save) await offer.save(); }
  const during = { $gte: offer.startsAt, $lt: offer.endsAt };
  const [inquiries, quotes, projects, meetings, onboardings] = await Promise.all([
    Inquiry.find({ createdAt: during }).lean(), Quote.find({ createdAt: during }).lean(),
    Project.find({ createdAt: during, status: { $nin: ['pitch', 'declined'] }, addedFinished: { $ne: true } }).lean(), Meeting.find({ createdAt: during }).lean(), Onboarding.find({ completedAt: during }).lean(),
  ]);
  type Row = { createdAt?: Date };
  const events = ([
   
    ...inquiries.map((x) => ({ who: x.clerkUserId ? { account: x.clerkUserId } : { email: x.email }, source: 'enquiry' as const, at: (x as Row).createdAt! })),
    ...quotes.map((x) => ({ who: { account: x.clerkUserId || x.clientId, email: x.contact?.email }, source: (x.versions?.length && !x.clerkUserId ? 'proposal' : 'quote') as Source, at: (x as Row).createdAt! })),
    ...projects.map((x) => ({ who: { account: x.clerkUserId }, source: (x.brief ? 'brief' : 'project') as Source, at: (x as Row).createdAt! })),
    ...meetings.map((x) => ({ who: { account: x.clerkUserId }, source: 'meeting' as const, at: (x as Row).createdAt! })),
    ...onboardings.map((x) => ({ who: { account: x.clerkUserId }, source: 'onboarding' as const, at: x.completedAt! })),
  ] as { who: Who; source: Source; at: Date }[]).filter((e) => e.who.account || e.who.email).sort((a, b) => a.at.getTime() - b.at.getTime());
  const people: { who: string; source: Source; engagedAt: Date; heldUntil: Date }[] = [], seen = new Set<string>();
  let already = 0, notNew = 0, team = 0;
  for (const e of events) {
    const me = await resolve(e.who), keys = [me.account, me.email].filter((k): k is string => !!k);
    if (!keys.length || keys.some((k) => seen.has(k))) { keys.forEach((k) => seen.add(k)); continue; }
    keys.forEach((k) => seen.add(k));
    if (await skip(me)) team++;
    else if ((await holdsOf(me, { offerId: offer._id })).length) already++;
    else if (!(await isNew(me, e.at))) notNew++;
    else {
      people.push({ who: me.email ?? me.account!, source: e.source, engagedAt: e.at, heldUntil: heldUntil(offer, e.at) });
      if (save) await engage(me, e.source, e.at, offer);
    }
  }
  return { offer: existing ? 'already there' : save ? 'added' : 'would be added', people, already, notNew, team };
}
