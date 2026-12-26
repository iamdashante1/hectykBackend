import type { EmailWebhookEvent } from '@clerk/express/webhooks';
import { env } from '../config/env.js';
import { HttpError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { portalLink } from '../lib/links.js';
import { EmailLog } from '../models/EmailLog.js';
import { deliver } from './email.js';
import { notify } from './notify.js';

type ClerkEmail = EmailWebhookEvent['data'];

const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');

/** Our design for one of Clerk's emails, or null when we have none or it lacks something the design needs. */
function ours(e: ClerkEmail): { template: string; data: Record<string, string> } | null {
  const code = text(e.data?.otp_code);
  const event_date = `${new Intl.DateTimeFormat('en', { dateStyle: 'long', timeStyle: 'short', timeZone: 'America/Jamaica' }).format(new Date())} (Jamaica time)`;
  switch (e.slug) {
    case 'verification_code': return code ? { template: 'verify', data: { code } } : null;
    case 'reset_password_code': return code ? { template: 'reset', data: { code } } : null;
    case 'password_changed': return { template: 'pw-changed', data: { event_date, settings_url: portalLink('/settings#security') } };
    case 'new_device_sign_in': return { template: 'signin', data: { event_date, settings_url: portalLink('/settings#security') } };
    case 'primary_email_address_changed': { const new_email = text(e.data?.new_email_address); return new_email ? { template: 'email-changed', data: { new_email, event_date } } : null; }
    default: return null;
  }
}

/**
 * Clerk hands us an email only when "Delivered by Clerk" is off for it (Clerk dashboard, Customization, Emails). Then we are
 * the only ones who can send it, and people wait for these codes to get in. So: ours when it fits, Clerk's own words
 * otherwise, and an error when it didn't go, so that Clerk tries again.
 */
export async function sendClerkEmail(e: ClerkEmail) {
  if (e.delivered_by_clerk !== false || !e.to_email_address) return;
  const key = `clerk-email-${e.id}`, own = ours(e);
  let r = own ? await notify({ to: e.to_email_address, template: own.template, data: own.data, dedupeKey: key }) : null;
  if ((!r || r.status === 'failed') && e.subject && e.body) {
    if (r?.status === 'failed') logger.error({ source: 'clerk-email', slug: e.slug, message: r.error });
    if (await EmailLog.exists({ dedupeKey: key, status: 'accepted' })) return;
    r = await deliver({ to: e.to_email_address, subject: e.subject, html: e.body, text: e.body_plain ?? '', idempotencyKey: `${key}-clerk`, logged: true });
    await EmailLog.updateOne({ dedupeKey: key }, { $set: { template: `clerk:${e.slug ?? 'unknown'}`, to: e.to_email_address, status: r.status, providerId: r.status === 'accepted' ? r.providerId : undefined, error: r.status === 'failed' ? r.error : r.status === 'skipped' ? r.reason : undefined } }, { upsert: true });
  }
  if (r?.status === 'accepted' || (r?.status === 'skipped' && r.reason === 'already sent')) return;
  logger.error({ source: 'clerk-email', slug: e.slug, message: env.RESEND_API_KEY ? 'not sent' : 'email is not set up, but Clerk is told not to deliver' });
  throw new HttpError(502, 'email_failed', 'The email could not be sent');
}
