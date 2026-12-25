import type { Request, RequestHandler } from 'express';
import { idParam, isStaff, ownerOf } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { HttpError, forbidden, notFound } from '../lib/errors.js';
import { Testimonial, type TestimonialDoc } from '../models/Testimonial.js';
import { Onboarding, Project } from '../models/Work.js';
import { decisionBody, statusQuery, testimonialBody } from '../schemas/testimonials.js';
import { describeUsers } from '../services/identity.js';
import { notifyStaff, pushNotification } from '../services/push.js';

/** Handlers for routes/testimonials.ts: clients leave a review, staff publish it or not, the website shows the published ones. */

/** The account's owner, or a team admin they chose: the review speaks for the business. */
const mayWrite = (req: Request) => !isStaff(req) && (req.principal!.orgRole !== 'member' || !!req.principal!.teamAdmin);
/** The website says every review is from a real client, so there has to be a project we accepted. */
const isClient = async (account: string) => !!(await Project.exists({ clerkUserId: account, status: { $in: ['onboarding', 'design', 'build', 'review', 'launched', 'paused'] } }));

const words = (t: TestimonialDoc) => ({ _id: t.id, rating: t.rating, quote: t.quote, name: t.name, role: t.role, company: t.company });
const mine = (t: TestimonialDoc | null) => t && { ...words(t), status: t.status, updatedAt: t.updatedAt };
const forStaff = (t: TestimonialDoc) => ({ ...words(t), status: t.status, version: t.version, clerkUserId: t.clerkUserId, updatedAt: t.updatedAt });

/** For the website: only published ones, and only what they agreed to show. */
export const getPublished: RequestHandler = async (_req, res, next) => {
  try {
    const rows = await Testimonial.find({ status: 'published' }).sort({ decidedAt: -1 }).limit(60);
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ data: rows.map(words) });
  } catch (e) { next(e); }
};

export const getMine: RequestHandler = async (req, res, next) => {
  try {
    if (isStaff(req)) throw forbidden('Reviews come from clients');
    const account = ownerOf(req), me = req.principal!.clerkUserId;
    const [t, client, people, onb] = await Promise.all([Testimonial.findOne({ clerkUserId: account }), isClient(account), describeUsers([me]), Onboarding.findOne({ clerkUserId: account }).select('answers').lean()]);
    const org = (onb?.answers as Record<string, string> | undefined)?.org ?? '';
    res.json({ data: { mayWrite: mayWrite(req), isClient: client, testimonial: mine(t), suggested: { name: people[me]?.name ?? '', role: people[me]?.jobTitle ?? '', company: people[me]?.company || org } } });
  } catch (e) { next(e); }
};

export const putMine: RequestHandler = async (req, res, next) => {
  try {
    if (!mayWrite(req)) throw forbidden('Only the account owner or a team admin can leave the review');
    const { agree: _agree, ...b } = testimonialBody.parse(req.body);
    const account = ownerOf(req);
    if (!(await isClient(account))) throw new HttpError(409, 'no_project', 'You can leave a review once we’ve started a project together.');
    const now = new Date();
    const save = () => Testimonial.findOneAndUpdate(
      { clerkUserId: account },
      { $set: { ...b, status: 'pending', by: req.principal!.clerkUserId, agreedAt: now }, $unset: { decidedAt: 1, decidedBy: 1 }, $inc: { version: 1 } },
      { upsert: true, returnDocument: 'after', runValidators: true },
    );
    // Two first saves at once: the second finds the row made by the first.
    const t = (await save().catch((e) => { if (e?.code === 11000) return save(); throw e; }))!;
    await audit(req, 'testimonial.save', account, `${b.name} left a ${b.rating}-star review`);
    await notifyStaff({ title: `${b.name} left a ${b.rating}-star review`, body: `Read it and decide if it goes on the website: “${b.quote.slice(0, 160)}${b.quote.length > 160 ? '…' : ''}”`, url: '/(app)/testimonials' });
    res.json({ data: mine(t) });
  } catch (e) { next(e); }
};

/** They can take it back at any time, published or not. */
export const deleteMine: RequestHandler = async (req, res, next) => {
  try {
    if (!mayWrite(req)) throw forbidden('Only the account owner or a team admin can remove the review');
    const t = await Testimonial.findOneAndDelete({ clerkUserId: ownerOf(req) });
    if (t) {
      await audit(req, 'testimonial.remove', t.clerkUserId, `${t.name} removed their review`);
      if (t.status === 'published') await notifyStaff({ title: `${t.name} removed their review`, body: 'It’s no longer on the website.', url: '/(app)/testimonials' });
    }
    res.status(204).end();
  } catch (e) { next(e); }
};

// ---------- staff ----------

export const getForStaff: RequestHandler = async (req, res, next) => {
  try {
    const status = statusQuery.parse(req.query.status);
    const rows = await Testimonial.find(status ? { status } : {}).sort({ updatedAt: -1 }).limit(200);
    res.json({ data: rows.map(forStaff) });
  } catch (e) { next(e); }
};

/** Publish it, or don't (also takes a published one down). Staff never change the words: they are the client's. */
export const patchForStaff: RequestHandler = async (req, res, next) => {
  try {
    const id = idParam(req), b = decisionBody.parse(req.body);
    const before = await Testimonial.findOneAndUpdate(
      { _id: id, version: b.version },
      { $set: { status: b.status, decidedAt: new Date(), decidedBy: req.principal!.clerkUserId } },
      { returnDocument: 'before' },
    );
    if (!before) throw (await Testimonial.exists({ _id: id })) ? new HttpError(409, 'changed', 'They just changed their review. Read it again first.') : notFound('Review');
    const t = (await Testimonial.findById(id)) ?? before;
    if (before.status !== b.status) {
      await audit(req, b.status === 'published' ? 'testimonial.publish' : 'testimonial.decline', t.clerkUserId, `${b.status === 'published' ? 'Published' : before.status === 'published' ? 'Took down' : 'Didn’t publish'} the review by ${t.name}`);
      if (b.status === 'published') await pushNotification(t.clerkUserId, { title: 'Your review is on our website', body: 'Thank you. You can change or remove it at any time.', url: '/portal/review' });
    }
    res.json({ data: forStaff(t) });
  } catch (e) { next(e); }
};
