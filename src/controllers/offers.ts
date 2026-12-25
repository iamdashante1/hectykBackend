import type { RequestHandler } from 'express';
import { z } from 'zod';
import { idParam, ownerOf, isStaff } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { HttpError, notFound } from '../lib/errors.js';
import { Offer, OfferHold, type OfferDoc } from '../models/Offer.js';
import { flagOn } from '../services/flags.js';
import { dayAfter, dayStart, eligibleOffer, extendHolds, publicOffers, refuseOverlap } from '../services/offers.js';

/** Promos: the public list, the client's own, and staff's side (services/offers.ts has the rules). */
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s); }, 'Not a date');
const body = z.object({
  name: z.string().trim().min(2).max(60).regex(/^[^\r\n]*$/, 'One line only'),
  amount: z.number().int().min(1).max(10_000_000),
  startsOn: ymd, endsOn: ymd, // days in Jamaica, both included
  holdMonths: z.number().int().min(1).max(12).default(2),
}).strict();
const edit = body.partial().extend({ holdMonths: z.number().int().min(1).max(12).optional() }).strict();

export const getOffers: RequestHandler = async (_req, res, next) => {
  try { res.set('Cache-Control', 'public, max-age=30').json({ data: await publicOffers() }); } catch (e) { next(e); }
};

export const getMyOffer: RequestHandler = async (req, res, next) => {
  try {
    const o = isStaff(req) || req.principal!.closesAt ? null : await eligibleOffer({ account: ownerOf(req) });
    res.json({ data: o && { name: o.name, amount: o.amount, until: o.until, held: o.held } });
  } catch (e) { next(e); }
};

const stateOf = (o: OfferDoc, now = new Date()) => (o.endsAt <= now ? 'ended' : o.startsAt > now ? 'upcoming' : 'running');
async function forStaff(rows: OfferDoc[]) {
  const counts = await OfferHold.aggregate<{ _id: unknown; holding: number; used: number }>([
    { $match: { offerId: { $in: rows.map((r) => r._id) } } },
    { $group: { _id: '$offerId', holding: { $sum: { $cond: [{ $and: [{ $not: ['$usedAt'] }, { $gte: ['$heldUntil', '$$NOW'] }] }, 1, 0] } }, used: { $sum: { $cond: ['$usedAt', 1, 0] } } } },
  ]);
  return rows.map((o) => {
    const c = counts.find((x) => String(x._id) === o.id);
    return { _id: o.id, name: o.name, amount: o.amount, startsAt: o.startsAt, endsAt: o.endsAt, holdMonths: o.holdMonths, state: stateOf(o), holding: c?.holding ?? 0, used: c?.used ?? 0 };
  });
}

export const getStaffOffers: RequestHandler = async (_req, res, next) => {
  try { res.json({ data: { on: await flagOn('promotions'), offers: await forStaff(await Offer.find().sort({ startsAt: -1 }).limit(100)) } }); } catch (e) { next(e); }
};

/** What a client, or someone who only enquired, is entitled to: for their screen and the proposal form. */
export const getOfferFor: RequestHandler = async (req, res, next) => {
  try {
    const q = z.object({ clientId: z.string().min(1).max(100).optional(), email: z.string().trim().toLowerCase().email().optional(), quoteId: z.string().regex(/^[a-f0-9]{24}$/i).optional() }).parse(req.query);
    res.json({ data: q.clientId || q.email ? await eligibleOffer({ account: q.clientId, email: q.email }, { except: q.quoteId }) : null });
  } catch (e) { next(e); }
};

export const postOffer: RequestHandler = async (req, res, next) => {
  try {
    const b = body.parse(req.body);
    const startsAt = dayStart(b.startsOn), endsAt = dayAfter(b.endsOn);
    if (endsAt <= new Date()) throw new HttpError(422, 'invalid_dates', 'The last day has already passed');
    await refuseOverlap(startsAt, endsAt);
    const o = await Offer.create({ name: b.name, amount: b.amount, holdMonths: b.holdMonths, startsAt, endsAt, createdBy: req.principal!.clerkUserId });
    await audit(req, 'offer.create', o.id, `Promo “${o.name}” created: J$${o.amount.toLocaleString('en-US')} off, ${b.startsOn} to ${b.endsOn}`);
    res.status(201).json({ data: (await forStaff([o]))[0] });
  } catch (e) { next(e); }
};

/** What people already hold keeps its amount, and lasts to the new end if that is later. Those who engage from now on get the new terms. */
export const patchOffer: RequestHandler = async (req, res, next) => {
  try {
    const b = edit.parse(req.body);
    const o = await Offer.findById(idParam(req));
    if (!o) throw notFound('Promo');
    const state = stateOf(o);
    if (state === 'ended') throw new HttpError(409, 'invalid_state', 'This promo is over. Make a new one instead.');
    const startsAt = b.startsOn ? dayStart(b.startsOn) : o.startsAt, endsAt = b.endsOn ? dayAfter(b.endsOn) : o.endsAt;
    if (state === 'running' && startsAt.getTime() !== o.startsAt.getTime()) throw new HttpError(409, 'started', 'It has already started, so its first day can’t change');
    if (endsAt <= new Date()) throw new HttpError(422, 'invalid_dates', 'The last day has already passed. To stop it now, end it.');
    await refuseOverlap(startsAt, endsAt, o.id);
    o.set({ startsAt, endsAt, ...(b.name ? { name: b.name } : {}), ...(b.amount ? { amount: b.amount } : {}), ...(b.holdMonths ? { holdMonths: b.holdMonths } : {}) });
    await o.save();
    await extendHolds(o);
    await audit(req, 'offer.update', o.id, `Promo “${o.name}” changed`);
    res.json({ data: (await forStaff([o]))[0] });
  } catch (e) { next(e); }
};

/** Stops a running promo now, or cancels one that hasn't started. */
export const endOffer: RequestHandler = async (req, res, next) => {
  try {
    const o = await Offer.findById(idParam(req));
    if (!o) throw notFound('Promo');
    const state = stateOf(o);
    if (state === 'upcoming') { await o.deleteOne(); await audit(req, 'offer.cancel', o.id, `Promo “${o.name}” cancelled before it started`); return void res.json({ data: null }); }
    if (state === 'running') { o.endsAt = new Date(); await o.save(); await audit(req, 'offer.end', o.id, `Promo “${o.name}” ended early`); }
    res.json({ data: (await forStaff([o]))[0] });
  } catch (e) { next(e); }
};
