import type { RequestHandler } from 'express';
import { z } from 'zod';
import { getTemplate } from '../email/templates.js';
import { env } from '../config/env.js';
import { HttpError } from '../lib/errors.js';
import { EmailLog, type Delivery } from '../models/EmailLog.js';
import { deliver, FROM_DASHANTE, teamAddress } from '../services/email.js';
import { getUserEmail } from '../services/identity.js';
import { newsletterEmailReady } from '../services/newsletter.js';
import { canResend, resendEmail } from '../services/resend.js';
import { idParam } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { me } from './admin.js';

/** Staff: the emails the server sent. Newsletter issues are counted on the issue instead (controllers/newsletter.ts). */
const PROBLEM = { $or: [{ status: 'failed' as const }, { delivery: { $in: ['failed', 'bounced', 'complained'] as Delivery[] } }] };
const PAGE = 50;
const name = (template: string) => (template === 'test' ? 'Test email' : template.startsWith('clerk:') ? 'Sign-in and security' : getTemplate(template)?.n ?? template);
const query = z.object({ show: z.enum(['all', 'problems']).default('all'), to: z.string().trim().max(254).optional(), before: z.string().regex(/^[a-f0-9]{24}$/i).optional() });

export const getEmails: RequestHandler = async (req, res, next) => {
  try {
    const q = query.parse(req.query), since = { createdAt: { $gte: new Date(Date.now() - 30 * 86_400_000) } };
    const filter = { ...(q.show === 'problems' ? PROBLEM : {}), ...(q.to ? { to: { $regex: q.to.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } } : {}), ...(q.before ? { _id: { $lt: q.before } } : {}) };
    const [rows, sent, delivered, problems] = await Promise.all([
      EmailLog.find(filter).sort({ _id: -1 }).limit(PAGE + 1).select('template to status error delivery deliveryAt deliveryNote createdAt providerId +retry').lean(),
      EmailLog.countDocuments({ ...since, status: 'accepted' }), EmailLog.countDocuments({ ...since, delivery: 'delivered' }), EmailLog.countDocuments({ ...since, ...PROBLEM }),
    ]);
    const items = rows.slice(0, PAGE).map(({ providerId, retry, ...r }) => ({ ...r, name: name(r.template), canResend: canResend({ ...r, providerId, retry }) }));
    res.json({ data: {
      items, next: rows.length > PAGE ? String(items.at(-1)!._id) : null, last30: { sent, delivered, problems },
      setup: {
        sending: !!(env.RESEND_API_KEY && env.EMAIL_FROM), from: env.EMAIL_FROM, personal: FROM_DASHANTE, replyTo: env.EMAIL_REPLY_TO ?? null,
        tracking: !!env.RESEND_WEBHOOK_SECRET, newsletter: newsletterEmailReady(), welcome: !!env.CLERK_WEBHOOK_SIGNING_SECRET, feedback: !!env.FEEDBACK_URL,
      },
    } });
  } catch (e) { next(e); }
};

/** Proves this server can send: one short email to the person who asked. */
export const postEmailTest: RequestHandler = async (req, res, next) => {
  try {
    const to = await getUserEmail(me(req)) ?? teamAddress();
    if (!to) throw new HttpError(422, 'no_address', 'We could not find your email address to send the test to');
    const words = 'This is a test from the Hectyk server. If you can read it, emails are working.';
    const r = await deliver({ to, subject: 'Test email from Hectyk', text: words, html: `<p>${words}</p>`, logged: true });
    if (r.status === 'skipped') throw new HttpError(503, 'not_configured', 'Email is not set up on the server');
    await EmailLog.create({ template: 'test', to, status: r.status, ...(r.status === 'accepted' ? { providerId: r.providerId } : { error: r.error }) });
    // Staff only, so they get the real reason, such as a key Resend rejects.
    if (r.status === 'failed') throw new HttpError(502, 'email_failed', `Resend refused it: ${r.error}`);
    res.json({ data: { sentTo: to } });
  } catch (e) { next(e); }
};

/** Staff send one from the list again. */
export const postEmailResend: RequestHandler = async (req, res, next) => {
  try {
    const { result, email } = await resendEmail(idParam(req));
    await audit(req, 'email.resend', email._id, `"${name(email.template)}" to ${email.to} ${result.status === 'accepted' ? 'sent again' : 'not sent again: they turned these off'}`);
    res.status(201).json({ data: result });
  } catch (e) { next(e); }
};
