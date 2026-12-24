import { Resend } from 'resend';
import { env } from '../config/env.js';
import { EmailDataError, renderEmail } from '../email/templates.js';
import type { Sender } from '../schemas/projectEmails.js';
import { portalLink } from '../lib/links.js';
import { apiUrl } from '../lib/tokens.js';

export type SendResult =
  | { status: 'accepted'; providerId: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string };

const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;

/** Emails written and signed by Dashante come from Dashante, and replies go there. Everything else comes from EMAIL_FROM (support@). */
export const FROM_DASHANTE = 'Dashante at Hectyk <dashante@hectyk.com>';
const PERSONAL = new Set(['thank-you']);

/** Address people reply to and the team reads: shown in email footers and used as the internal recipient. */
export const teamAddress = () => env.EMAIL_REPLY_TO ?? env.EMAIL_FROM?.match(/<([^>]+)>/)?.[1] ?? env.EMAIL_FROM;

/** Values every template may need; callers override per message. */
const defaults = (): Record<string, string> => ({
  dashboard_url: portalLink(),
  settings_url: portalLink('/settings'),
  support_url: portalLink('/support'),
  // Footer links (email-templates/emails.js maps each footer label to its own address).
  privacy_url: `${env.APP_URL.replace(/\/$/, '')}/legal/privacy`,
  terms_url: `${env.APP_URL.replace(/\/$/, '')}/legal/terms`,
  // "Open in admin" / "Admin dashboard": the staff area unless a separate admin app is configured.
  admin_url: env.ADMIN_URL ?? portalLink('/staff'),
  // The group photo in the thank-you email. Without a public API address it is left out, never a broken picture.
  photo_url: apiUrl('/email/crew-hug.jpg') ?? '',
  ...(teamAddress() ? { team_email: teamAddress()! } : {}),
});

/**
 * Sends one rendered template through Resend. "accepted" means Resend took the request; it does NOT mean the
 * message was delivered. Returns "skipped" (never a fake success) when Resend or a sender address isn't configured.
 * Bad template data is reported as "failed" rather than thrown, so a mail problem never breaks the request that triggered it.
 */
export async function sendTemplate(opts: {
  to: string;
  template: string;
  data: Record<string, string>;
  replyTo?: string;
  /** Which of our addresses. Left out: the template's usual one. */
  sender?: Sender;
  /** Same key => Resend de-duplicates retries, so one event never sends twice. */
  idempotencyKey?: string;
  /** Set when the caller keeps an EmailLog row: delivery events then know there is one to update. */
  logged?: boolean;
}): Promise<SendResult> {
  if (!resend || !env.EMAIL_FROM) return { status: 'skipped', reason: 'RESEND_API_KEY or EMAIL_FROM not configured' };
  let email: Content;
  try {
    email = renderEmail(opts.template, opts.data, { defaults: defaults(), allowHttp: env.NODE_ENV !== 'production' });
  } catch (e) {
    return { status: 'failed', error: e instanceof EmailDataError ? e.message : 'template render error' };
  }
  const { sender = PERSONAL.has(opts.template) ? 'dashante' : 'support', ...rest } = opts;
  return deliver({ ...(sender === 'dashante' ? { from: FROM_DASHANTE, replyTo: FROM_DASHANTE } : {}), ...rest, ...email });
}

interface Content { subject: string; html: string; text: string }
/** Sends finished words as they are. Only for mail another service wrote for us (Clerk's); everything of ours is a template. */
export async function deliver(opts: Content & { to: string; from?: string; replyTo?: string; idempotencyKey?: string; logged?: boolean }): Promise<SendResult> {
  if (!resend || !env.EMAIL_FROM) return { status: 'skipped', reason: 'RESEND_API_KEY or EMAIL_FROM not configured' };
  try {
    const { data, error } = await resend.emails.send(
      // Emails say "reply to this email", so replies go to the inbox the team reads.
      { from: opts.from ?? env.EMAIL_FROM, to: opts.to, subject: opts.subject, html: opts.html, text: opts.text, replyTo: opts.replyTo ?? env.EMAIL_REPLY_TO, ...(opts.logged ? { tags: [{ name: 'log', value: '1' }] } : {}) },
      opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : undefined,
    );
    if (error || !data) return { status: 'failed', error: error?.message ?? 'unknown Resend error' };
    return { status: 'accepted', providerId: data.id };
  } catch (e) {
    return { status: 'failed', error: e instanceof Error ? e.message : String(e) };
  }
}

/** A sent email as Resend has it, word for word. Null when Resend no longer keeps it. */
export async function readSent(providerId: string): Promise<(Content & { from: string; replyTo?: string }) | null> {
  if (!resend) return null;
  const { data, error } = await resend.emails.get(providerId);
  if (error && error.name !== 'not_found') throw new Error(error.message);
  return data?.html ? { from: data.from, replyTo: data.reply_to?.[0], subject: data.subject, html: data.html, text: data.text ?? '' } : null;
}
