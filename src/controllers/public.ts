import { greetingName } from '../lib/greeting.js';
import type { RequestHandler } from 'express';
import { getAuth } from '@clerk/express';
import { env } from '../config/env.js';
import { clerkConfigured } from '../middleware/auth.js';
import { Inquiry } from '../models/Inquiry.js';
import { Subscriber } from '../models/Subscriber.js';
import { INQUIRY_SUBJECTS, type INQUIRY_SOURCES, inquirySchema, newsletterSchema } from '../schemas/public.js';
import { teamAddress, type SendResult } from '../services/email.js';
import { notify } from '../services/notify.js';
import { notifyStaff } from '../services/push.js';
import { reportProblem, safePath } from '../services/problems.js';
import { sendPage } from '../lib/page.js';
import { sendWelcome, unsubscribeTokenValid } from '../services/newsletter.js';
import { isBanned } from '../services/bans.js';
import { introducedByLink } from '../services/referrals.js';
import { recordEngagement } from '../services/offers.js';
import { day } from '../lib/dates.js';
import { logger } from '../lib/logger.js';
import { clientErrorSchema } from '../schemas/public.js';

/** Handlers for routes/public.ts (wiring, paths and middleware live there). */

const SOURCE_LABEL: Record<(typeof INQUIRY_SOURCES)[number], string> = { google: 'Google', ai: 'An AI assistant', instagram: 'Instagram', whatsapp: 'WhatsApp', referral: 'A friend or client', website: 'A website we made', other: 'Somewhere else' };
export const SUBJECT_LABEL: Record<(typeof INQUIRY_SUBJECTS)[number], string> = { general: 'General question', website: 'Website', ai: 'AI & automation', strategy: 'Strategy & consulting', partnership: 'Ongoing partnership', existing: 'Existing project or billing', other: 'Something else' };


export const unsubTarget = (req: import('express').Request) => {
  const s = String(req.query.s ?? ''), t = req.query.t;
  return /^[a-f0-9]{24}$/i.test(s) && unsubscribeTokenValid(s, t) ? s : null;
};

export const home = { href: env.APP_URL, label: 'Go to hectyk.com' };

export const postInquiries: RequestHandler = async (req, res, next) => {
  try {
    const { ref, ...body } = inquirySchema.parse(req.body);
    const clerkUserId = clerkConfigured ? getAuth(req).userId ?? undefined : undefined;
    // A banned client can still write to us, and the message says so. They get no reply by themselves and no promo.
    const banned = await isBanned({ account: clerkUserId, email: body.email });
    const doc = await Inquiry.create({ ...body, clerkUserId, ...(banned ? { banned } : {}) });
    const hold = banned ? null : await recordEngagement(clerkUserId ? { account: clerkUserId } : { email: body.email }, 'enquiry');
    const introduced = !banned && !!ref && await introducedByLink(ref, { who: clerkUserId ? { account: clerkUserId } : { email: body.email }, name: body.name, inquiryId: doc.id });
    await notifyStaff({ title: `New enquiry from ${body.name}${banned ? ' (banned)' : ''}`, body: body.message.slice(0, 140), url: `/(app)/enquiry/${doc.id}` });

    // Emails run after the inquiry is stored, so a mail failure never loses the message.
    const to = teamAddress();
    const internal: SendResult = to
      ? await notify({
          to,
          replyTo: body.email,
          template: 'inquiry-internal',
          data: { client_full_name: body.name, email: body.email, message: [body.subject && `Subject: ${SUBJECT_LABEL[body.subject]}`, body.source && `Heard about us: ${SOURCE_LABEL[body.source]}`, introduced && 'Introduced by a client. See Referrals in the app.', body.message].filter(Boolean).join('\n\n') },
          dedupeKey: `inquiry-internal-${doc.id}`,
        })
      : { status: 'skipped', reason: 'no team address configured' };
    // The auto-reply promises a response time, so it is only sent once the owner has configured one.
    const ack: SendResult = env.INQUIRY_RESPONSE_WINDOW
      ? await notify({
          to: body.email,
          template: 'inquiry-received',
          data: {
            client_name: greetingName(body.name),
            message: body.message,
            offer_note: hold && !hold.usedAt && hold.heldUntil > new Date() ? `J$${hold.amount.toLocaleString('en-US')} off a website package, until ${day(hold.heldUntil)}` : '',
            response_window: env.INQUIRY_RESPONSE_WINDOW,
            dashboard_url: `${env.APP_URL}/sign-up`,
          },
          dedupeKey: `inquiry-ack-${doc.id}`,
        })
      : { status: 'skipped', reason: 'INQUIRY_RESPONSE_WINDOW not configured' };
    const record = (r: SendResult) => ({
      status: r.status,
      providerId: r.status === 'accepted' ? r.providerId : undefined,
      error: r.status === 'failed' ? r.error : r.status === 'skipped' ? r.reason : undefined,
    });
    doc.notification = record(internal);
    doc.acknowledgement = record(ack);
    await doc.save();
    res.status(201).json({ data: { id: doc.id } });
  } catch (e) { next(e); }
};

export const postNewsletter: RequestHandler = async (req, res, next) => {
  try {
    const { email } = newsletterSchema.parse(req.body);
    // Idempotent: re-subscribing the same address succeeds without creating a duplicate. Someone who unsubscribed
    // and signs up again is subscribed again (they asked to, here).
    const before = await Subscriber.findOne({ email: email.toLowerCase() });
    const sub = await Subscriber.findOneAndUpdate(
      { email: email.toLowerCase() },
      { $set: { status: 'subscribed' }, $unset: { unsubscribedAt: 1, stoppedBy: 1 }, $setOnInsert: { email: email.toLowerCase() } },
      { upsert: true, returnDocument: 'after' },
    );
    const fresh = !before || before.status === 'unsubscribed';
    if (fresh && sub) await sendWelcome(sub.id, sub.email);
    res.status(201).json({ data: { subscribed: true } });
  } catch (e) { next(e); }
};

export const getNewsletterUnsubscribe: RequestHandler = async (req, res) => {
  const id = unsubTarget(req);
  if (!id) return sendPage(res, 404, { title: 'This link isn’t valid', body: 'Check you used the whole link from the email, or reply to any newsletter and we’ll remove you.', tone: 'warn', link: home });
  let sub;
  try { sub = await Subscriber.findById(id); }
  catch { return sendPage(res, 503, { title: 'Please try again', body: 'We couldn’t open this page just now. Try again in a few minutes, or reply to any newsletter and we’ll remove you.', tone: 'warn', link: home }); }
  if (!sub || sub.status === 'unsubscribed') return sendPage(res, 200, { title: 'You’re unsubscribed', body: 'You won’t receive any more newsletter emails from Hectyk.', link: home });
  sendPage(res, 200, { title: 'Unsubscribe from Hectyk’s newsletter?', body: `${sub.email} will stop receiving “Notes from the studio”.`, form: { action: req.originalUrl, label: 'Unsubscribe' } });
};

export const postNewsletterUnsubscribe: RequestHandler = async (req, res) => {
  const id = unsubTarget(req);
  if (!id) return sendPage(res, 404, { title: 'This link isn’t valid', body: 'Reply to any newsletter and we’ll remove you.', tone: 'warn', link: home });
  try { await Subscriber.updateOne({ _id: id, status: { $ne: 'unsubscribed' } }, { status: 'unsubscribed', unsubscribedAt: new Date() }); }
  catch (e) {
    logger.error({ source: 'unsubscribe', message: e instanceof Error ? e.message : String(e) });
    return sendPage(res, 503, { title: 'That didn’t work', body: 'You’re still subscribed, because we couldn’t save the change. Please try again in a few minutes, or reply to any newsletter and we’ll remove you.', tone: 'warn', link: home });
  }
  sendPage(res, 200, { title: 'You’re unsubscribed', body: 'You won’t receive any more newsletter emails from Hectyk. Changed your mind? Sign up again any time at hectyk.com.', link: home });
};

export const postClientErrors: RequestHandler = (req, res) => {
  const parsed = clientErrorSchema.safeParse(req.body);
  if (!parsed.success) return void res.status(204).end(); // beacons can't act on errors; just drop malformed ones
  logger.error({ source: 'client', ...parsed.data });
  void reportProblem('Website', `On ${safePath(parsed.data.path)}`);
  res.status(204).end();
};
