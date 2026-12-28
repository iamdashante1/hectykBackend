import type { RequestHandler } from 'express';
import { idParam, isStaff, ownerOf } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { forbidden, HttpError, notFound } from '../lib/errors.js';
import { isLocalClient } from '../lib/links.js';
import { Inquiry } from '../models/Inquiry.js';
import { Referral, type ReferralDoc } from '../models/Referral.js';
import { Retainer } from '../models/Retainer.js';
import { claimBody, closeBody, planBody, quietBody, referralBody } from '../schemas/referrals.js';
import { describeLocalClients } from '../services/clients.js';
import { describeUsers } from '../services/identity.js';
import { forReferrer, introduce, introducedByLink, linkFor, mayRefer, planLine, referrerOf } from '../services/referrals.js';
import { flagOn } from '../services/flags.js';

/** The account's owner and its admins: the free month is the organization's. */
const manages: RequestHandler = (req, _res, next) => next(isStaff(req) || (req.principal!.orgRole === 'member' && !req.principal!.teamAdmin) ? forbidden('Only the organization’s owner and admins can see this') : undefined);
export const ownersOnly = manages;

/** Their link, and how each introduction is going. */
export const getMine: RequestHandler = async (req, res, next) => {
  try {
    const account = ownerOf(req);
    const [link, open, client, list] = await Promise.all([linkFor(account), flagOn('referrals'), mayRefer(account), Referral.find({ referrer: account }).sort({ createdAt: -1 }).limit(100)]);
    res.json({ data: { open, client, link, referrals: list.map(forReferrer) } });
  } catch (e) { next(e); }
};

/** Whether a link works. Says nothing about whose it is. */
export const getCheck: RequestHandler = async (req, res, next) => {
  try { res.json({ data: { valid: !!(await referrerOf(req.params.code)) } }); } catch (e) { next(e); }
};

/** Someone who came by a link and made an account instead of writing to us. The answer never says why it didn't count. */
export const postClaim: RequestHandler = async (req, res, next) => {
  try {
    const { code } = claimBody.parse(req.body);
    res.json({ data: { counted: await introducedByLink(code, { who: { account: ownerOf(req) } }) } });
  } catch (e) { next(e); }
};

/** They closed the pop-up about their free month. Only their own; doing it twice changes nothing. */
export const postSeen: RequestHandler = async (req, res, next) => {
  try {
    await Referral.updateOne({ _id: idParam(req), referrer: ownerOf(req), status: 'given', 'reward.seenAt': { $exists: false } }, { $set: { 'reward.seenAt': new Date() } });
    res.status(204).end();
  } catch (e) { next(e); }
};

// ---------- staff ----------
/** With names, for staff only, and the lines to choose from when we couldn't tell which is the plan. */
async function forStaff(list: ReferralDoc[]) {
  const ids = [...new Set(list.flatMap((r) => [r.referrer, ...(r.account ? [r.account] : [])]))], local = ids.filter(isLocalClient);
  const people = { ...(await describeUsers(ids.filter((id) => !isLocalClient(id)))), ...(await describeLocalClients(local)) };
  const leads = new Map((await Inquiry.find({ _id: { $in: list.flatMap((r) => (r.inquiryId ? [r.inquiryId] : [])) } }).select('name').lean()).map((q) => [String(q._id), q.name]));
  const asking = list.filter((r) => r.status === 'earned' && r.askedAt && !r.noPlan).map((r) => r.referrer);
  const plans = asking.length ? await Retainer.find({ clientId: { $in: asking }, status: 'active' }) : [];
  return list.map((r) => ({
    ...r.toObject({ versionKey: false }),
    referrerName: people[r.referrer]?.name || people[r.referrer]?.email || 'A client',
    personName: r.name || (r.inquiryId && leads.get(r.inquiryId)) || (r.account && people[r.account]?.name) || r.email || 'Someone new',
    ...(asking.includes(r.referrer) && r.status === 'earned' ? { choose: plans.filter((p) => p.clientId === r.referrer && planLine(p.lines) < 0).flatMap((p) => p.lines.map((l, line) => ({ retainerId: p.id as string, line, description: l.description }))) } : {}),
  }));
}
const one = async (r: ReferralDoc) => (await forStaff([r]))[0];
const load = async (id: string) => { const r = await Referral.findById(id); if (!r) throw notFound('Referral'); return r; };

export const getForStaff: RequestHandler = async (req, res, next) => {
  try {
    const clientId = typeof req.query.clientId === 'string' ? req.query.clientId : undefined, inquiryId = typeof req.query.inquiryId === 'string' ? req.query.inquiryId : undefined;
    const list = await Referral.find({ ...(clientId ? { referrer: clientId } : {}), ...(inquiryId ? { inquiryId } : {}) }).sort({ createdAt: -1 }).limit(200);
    res.json({ data: { referrals: await forStaff(list), ...(clientId ? { link: await linkFor(clientId) } : {}) } });
  } catch (e) { next(e); }
};

export const postForStaff: RequestHandler = async (req, res, next) => {
  try {
    const b = referralBody.parse(req.body);
    if (!(await flagOn('referrals'))) throw new HttpError(409, 'referrals_off', 'Referrals are switched off. Turn them on in Switches first.');
    if (!(await mayRefer(b.referrerId))) throw new HttpError(409, 'not_a_client', 'Only someone with a project can refer. Choose another client.');
    const lead = b.inquiryId ? await Inquiry.findById(b.inquiryId) : null;
    if (b.inquiryId && !lead) throw notFound('Lead');
    const email = b.email ?? lead?.email ?? undefined, account = lead?.clerkUserId ?? undefined;
    const r = await introduce({ referrer: b.referrerId, via: 'staff', who: account || email ? { account, email } : undefined, name: b.name ?? lead?.name, inquiryId: b.inquiryId });
    const x = await one(r);
    await audit(req, 'referral.create', r.id, `${x!.personName} was introduced by ${x!.referrerName}`);
    res.status(201).json({ data: x });
  } catch (e) { next(e); }
};

/** Paid in full in a way we can't see: a project without a proposal, or a last payment billed separately. */
export const postEarned: RequestHandler = async (req, res, next) => {
  try {
    const id = idParam(req), now = new Date();
    const r = await Referral.findOneAndUpdate({ _id: id, status: { $in: ['introduced', 'signed'] } }, { $set: { status: 'earned', earnedAt: now, byStaff: true } }, { returnDocument: 'after' });
    if (!r) { await load(id); throw new HttpError(409, 'invalid_state', 'This one has already been earned or closed'); }
    await audit(req, 'referral.earned', id, 'Marked paid in full, so the free month is owed');
    res.json({ data: await one(r) });
  } catch (e) { next(e); }
};

export const postClose: RequestHandler = async (req, res, next) => {
  try {
    const id = idParam(req), { reason } = closeBody.parse(req.body);
    const r = await Referral.findOneAndUpdate({ _id: id, status: { $in: ['introduced', 'signed', 'earned'] } }, { $set: { status: 'closed', closedAt: new Date(), closedReason: reason, byStaff: true } }, { returnDocument: 'after' });
    if (!r) { await load(id); throw new HttpError(409, 'invalid_state', 'A free month that was given, or one already closed, can’t be closed'); }
    await audit(req, 'referral.close', id, `Closed: ${reason}`);
    res.json({ data: await one(r) });
  } catch (e) { next(e); }
};

/** The person introduced asked us to stop telling the client how far things have got, or changed their mind. */
export const postQuiet: RequestHandler = async (req, res, next) => {
  try {
    const { on } = quietBody.parse(req.body), r = await load(idParam(req));
    r.quiet = on || undefined; await r.save();
    await audit(req, 'referral.quiet', r.id, on ? 'Their progress is no longer shared with the client' : 'Their progress is shared with the client again');
    res.json({ data: await one(r) });
  } catch (e) { next(e); }
};

/** Staff say which line of the client's monthly plan is the plan, or that none is. */
export const postPlan: RequestHandler = async (req, res, next) => {
  try {
    const b = planBody.parse(req.body), r = await load(idParam(req));
    if (r.status !== 'earned') throw new HttpError(409, 'invalid_state', 'No free month is waiting on this');
    if (b.retainerId) {
      const p = await Retainer.findOne({ _id: b.retainerId, clientId: r.referrer });
      if (!p?.lines[b.line!]) throw notFound('Monthly plan');
      p.lines.forEach((l, i) => { l.plan = i === b.line; });
      await p.save();
      await audit(req, 'retainer.update', p.id, `“${p.lines[b.line!]!.description}” is the plan itself`);
    } else await Referral.updateMany({ referrer: r.referrer, status: 'earned' }, { $set: { noPlan: true } });
    await audit(req, 'referral.plan', r.id, b.retainerId ? 'The free month goes on their plan' : 'They have no plan, so they get a month of Care');
    res.json({ data: await one(await load(r.id)) });
  } catch (e) { next(e); }
};
