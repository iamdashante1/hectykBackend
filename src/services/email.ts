import { Resend } from 'resend';
import { env } from '../config/env.js';
import { EmailDataError, renderEmail } from '../email/templates.js';
import { portalLink } from '../lib/links.js';

export type SendResult =
  | { status: 'accepted'; providerId: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string };

const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;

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
  /** Same key => Resend de-duplicates retries, so one event never sends twice. */
  idempotencyKey?: string;
}): Promise<SendResult> {
  if (!resend || !env.EMAIL_FROM) return { status: 'skipped', reason: 'RESEND_API_KEY or EMAIL_FROM not configured' };
  let email;
  try {
    email = renderEmail(opts.template, opts.data, { defaults: defaults(), allowHttp: env.NODE_ENV !== 'production' });
  } catch (e) {
    return { status: 'failed', error: e instanceof EmailDataError ? e.message : 'template render error' };
  }
  try {
    const { data, error } = await resend.emails.send(
      { from: env.EMAIL_FROM, to: opts.to, subject: email.subject, html: email.html, text: email.text, replyTo: opts.replyTo },
      opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : undefined,
    );
    if (error || !data) return { status: 'failed', error: error?.message ?? 'unknown Resend error' };
    return { status: 'accepted', providerId: data.id };
  } catch (e) {
    return { status: 'failed', error: e instanceof Error ? e.message : String(e) };
  }
}
