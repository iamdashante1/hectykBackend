import type { RequestHandler } from 'express';
import { env } from '../config/env.js';
import { idParam } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { HttpError, notFound } from '../lib/errors.js';
import { sendPage } from '../lib/page.js';
import { NewsletterIssue, Subscriber } from '../models/Subscriber.js';
import { draftBody, issueBody, scheduleBody } from '../schemas/admin.js';
import { getUserEmail } from '../services/identity.js';
import { audienceSizes, contentOf, deliverIssue, hostFor, newsletterEmailReady, previewUrl, previewValid, renderNewsletter, sendingNow, sendTest, startIssue, viewUrl } from '../services/newsletter.js';
import { me } from './admin.js';

/** The newsletter. Staff handlers are wired in routes/admin.ts; the public "Read online" page in routes/public.ts. */
const EDITABLE: ('draft' | 'scheduled' | 'failed')[] = ['draft', 'scheduled', 'failed'];
const editable = (status: string) => (EDITABLE as string[]).includes(status);
const mustBeReady = () => { if (!newsletterEmailReady()) throw new HttpError(503, 'email_unavailable', 'Emails are not set up on the server'); };
const locked = () => new HttpError(409, 'invalid_state', 'This issue was already sent, so it can’t be changed');
const find = async (id: string) => { const i = await NewsletterIssue.findById(id); if (!i) throw notFound('Issue'); return i; };
/** With the page staff can open to see it: the public one once sent, a private preview before. */
const show = (i: Awaited<ReturnType<typeof find>>) => ({ ...i.toObject(), viewUrl: i.status === 'sent' ? viewUrl(i.id) : previewUrl(i.id) });
/** Throws the same 422 as a bad request when the saved issue isn't ready to go. */
const complete = (i: Awaited<ReturnType<typeof find>>) => issueBody.parse({ ...contentOf(i), audience: i.audience });
const clean = (b: ReturnType<typeof draftBody.parse>) => ({ ...b, host: b.host || undefined, tipSteps: b.tipSteps?.filter(Boolean), links: b.links?.filter((l) => l.title || l.url || l.text) });

export const getNewsletter: RequestHandler = async (_req, res, next) => {
  try {
    const [unsubscribed, recent, issues, audience, sent] = await Promise.all([
      Subscriber.countDocuments({ status: 'unsubscribed' }),
      Subscriber.find({ status: { $ne: 'unsubscribed' } }).sort({ createdAt: -1 }).limit(200).select('email createdAt clerkUserId'),
      NewsletterIssue.find().sort({ createdAt: -1 }).limit(50),
      audienceSizes(), NewsletterIssue.countDocuments({ status: 'sent' }),
    ]);
    res.json({ data: { subscribers: audience.all, audience, unsubscribed, recent, issues: issues.map(show), nextNumber: sent + 1, nextHost: hostFor(sent + 1), emailReady: newsletterEmailReady() } });
  } catch (e) { next(e); }
};

export const postIssue: RequestHandler = async (req, res, next) => {
  try { res.status(201).json({ data: show(await NewsletterIssue.create({ ...clean(draftBody.parse(req.body)), createdBy: me(req) })) }); } catch (e) { next(e); }
};

export const putIssue: RequestHandler = async (req, res, next) => {
  try {
    const { host, ...b } = clean(draftBody.parse(req.body)), id = idParam(req), before = await find(id);
    // A scheduled issue goes out by itself, so it has to stay complete.
    if (before.status === 'scheduled') issueBody.parse(req.body);
    const i = await NewsletterIssue.findOneAndUpdate({ _id: id, status: { $in: EDITABLE } }, { $set: { ...b, ...(host ? { host } : {}) }, ...(host ? {} : { $unset: { host: 1 } }) }, { returnDocument: 'after' });
    if (!i) throw locked();
    res.json({ data: show(i) });
  } catch (e) { next(e); }
};

export const deleteIssue: RequestHandler = async (req, res, next) => {
  try {
    const i = await find(idParam(req));
    if (!(await NewsletterIssue.deleteOne({ _id: i._id, status: { $in: EDITABLE } })).deletedCount) throw locked();
    await audit(req, 'newsletter.delete', i.id, `Newsletter draft "${i.subject || 'Untitled'}" deleted`);
    res.status(204).end();
  } catch (e) { next(e); }
};

export const postIssueSchedule: RequestHandler = async (req, res, next) => {
  try {
    const { sendAt } = scheduleBody.parse(req.body);
    mustBeReady();
    const before = await find(idParam(req));
    if (!editable(before.status)) throw locked();
    complete(before);
    const i = await NewsletterIssue.findOneAndUpdate({ _id: before._id, status: { $in: EDITABLE } }, { status: 'scheduled', sendAt }, { returnDocument: 'after' });
    if (!i) throw locked();
    await audit(req, 'newsletter.schedule', i.id, `Newsletter "${i.subject}" scheduled for ${sendAt.toISOString()}`);
    res.json({ data: show(i) });
  } catch (e) { next(e); }
};

export const postIssueUnschedule: RequestHandler = async (req, res, next) => {
  try {
    const i = await NewsletterIssue.findOneAndUpdate({ _id: idParam(req), status: 'scheduled' }, { $set: { status: 'draft' }, $unset: { sendAt: 1 } }, { returnDocument: 'after' });
    if (!i) throw new HttpError(409, 'invalid_state', 'This issue is not scheduled');
    await audit(req, 'newsletter.unschedule', i.id, `Newsletter "${i.subject}" taken off the schedule`);
    res.json({ data: show(i) });
  } catch (e) { next(e); }
};

export const postIssueSend: RequestHandler = async (req, res, next) => {
  try {
    mustBeReady();
    const before = await find(idParam(req));
    if (!editable(before.status)) throw locked();
    complete(before);
    if (!(await audienceSizes())[before.audience]) throw new HttpError(409, 'no_subscribers', 'Nobody in this audience is subscribed yet');
    if (await sendingNow(before.id)) throw new HttpError(409, 'invalid_state', 'Another issue is still sending');
    const i = await startIssue(before.id, EDITABLE);
    if (!i) throw locked();
    await audit(req, 'newsletter.send', i.id, `Newsletter "${i.subject}" sent`);
    void deliverIssue(i.id); // in the background; the app shows progress from GET /newsletter
    res.status(202).json({ data: show(i) });
  } catch (e) { next(e); }
};

export const postNewsletterTest: RequestHandler = async (req, res, next) => {
  try {
    const b = clean(issueBody.parse(req.body));
    const to = await getUserEmail(me(req)) ?? env.EMAIL_REPLY_TO;
    if (!to) throw new HttpError(422, 'no_address', 'We could not find your email address to send the test to');
    const number = (await NewsletterIssue.countDocuments({ status: 'sent' })) + 1;
    const r = await sendTest(to, { ...b, host: b.host ?? hostFor(number), number });
    if (!r.ok) throw new HttpError(503, 'email_unavailable', r.error);
    res.json({ data: { sentTo: to } });
  } catch (e) { next(e); }
};

/** Writes and sends in one go: what the app did before drafts existed. */
export const postNewsletterSend: RequestHandler = async (req, res, next) => {
  try {
    const b = clean(issueBody.parse(req.body));
    mustBeReady();
    if (await sendingNow()) throw new HttpError(409, 'invalid_state', 'Another issue is still sending');
    const draft = await NewsletterIssue.create({ ...b, createdBy: me(req) });
    const i = (await startIssue(draft.id, ['draft']))!;
    await audit(req, 'newsletter.send', i.id, `Newsletter "${i.subject}" sent`);
    void deliverIssue(i.id);
    res.status(202).json({ data: show(i) });
  } catch (e) { next(e); }
};

/** "Read online". Sent issues are public; anything else needs the private preview key. */
export const getIssuePage: RequestHandler = async (req, res) => {
  const id = String(req.params.id);
  const i = /^[a-f0-9]{24}$/i.test(id) ? await NewsletterIssue.findById(id).catch(() => null) : null;
  const preview = !!i && i.status !== 'sent' && previewValid(id, req.query.key);
  if (!i || (i.status !== 'sent' && !preview)) return sendPage(res, 404, { title: 'We can’t find that issue', body: 'Check you used the whole link from the email.', tone: 'warn', link: { href: env.APP_URL, label: 'Go to hectyk.com' } });
  const c = contentOf(i), n = i.number ?? (await NewsletterIssue.countDocuments({ status: 'sent' })) + 1;
  if (preview) res.setHeader('X-Robots-Tag', 'noindex').setHeader('Cache-Control', 'no-store');
  res.type('html').send(renderNewsletter({ ...c, subject: c.subject || 'Untitled', headline: c.headline || 'Untitled', body: c.body || 'Nothing written yet.', host: c.host ?? hostFor(n), number: n }, '').html);
};
