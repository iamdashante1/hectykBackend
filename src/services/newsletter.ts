import { createHmac, timingSafeEqual } from 'node:crypto';
import { Resend } from 'resend';
import { env } from '../config/env.js';
import { NewsletterIssue, Subscriber } from '../models/Subscriber.js';
import { teamAddress } from './email.js';
import { logger } from '../lib/logger.js';

/**
 * The newsletter ("Notes from the studio"): rendering, signed unsubscribe links, the welcome email and sending an
 * issue to every subscriber. Every email carries a personal unsubscribe link and the List-Unsubscribe headers that
 * give Gmail/Yahoo their one-click unsubscribe button. Nothing here throws into a request: failures are recorded.
 */

const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;
export const newsletterEmailReady = () => !!(resend && env.EMAIL_FROM && env.API_PUBLIC_URL);

const secret = () => env.PAY_LINK_SECRET ?? env.CLERK_SECRET_KEY ?? '';
const sign = (id: string) => createHmac('sha256', secret()).update(`unsub:${id}`).digest('base64url').slice(0, 32);
export function unsubscribeTokenValid(id: string, token: unknown) {
  if (typeof token !== 'string' || !secret()) return false;
  const a = Buffer.from(token), b = Buffer.from(sign(id));
  return a.length === b.length && timingSafeEqual(a, b);
}
export const unsubscribeUrl = (subscriberId: string) =>
  `${(env.API_PUBLIC_URL ?? '').replace(/\/$/, '')}/api/newsletter/unsubscribe?s=${subscriberId}&t=${sign(subscriberId)}`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export const paragraphs = (body: string) => body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);

export interface IssueContent { subject: string; headline: string; body: string; ctaLabel?: string; ctaUrl?: string }

/** The email itself: same look as the rest of Hectyk's emails (ink header, white card, lime accent), table-based for email clients. */
export function renderNewsletter(c: IssueContent, unsubUrl: string): { html: string; text: string } {
  const F = "'Geist','Helvetica Neue',Helvetica,Arial,sans-serif";
  const paras = paragraphs(c.body);
  const cta = c.ctaLabel && c.ctaUrl ? `<tr><td style="padding:8px 0 4px;"><a href="${esc(c.ctaUrl)}" style="display:inline-block;background:#08090B;color:#F5F5F7;font-family:${F};font-size:15px;font-weight:600;text-decoration:none;border-radius:999px;padding:13px 22px;">${esc(c.ctaLabel)}</a></td></tr>` : '';
  const contact = teamAddress();
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(c.subject)}</title></head>
<body style="margin:0;padding:0;background:#F5F5F7;">
<div style="display:none;max-height:0;overflow:hidden;">${esc(paras[0]?.slice(0, 140) ?? '')}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F5F7"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;">
<tr><td bgcolor="#08090B" style="border-radius:22px 22px 0 0;padding:28px 32px;font-family:${F};font-size:22px;font-weight:600;letter-spacing:-0.5px;color:#F5F5F7;">hectyk<span style="color:#C8F542;">.</span></td></tr>
<tr><td bgcolor="#FFFFFF" style="border-radius:0 0 22px 22px;padding:32px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td style="font-family:${F};font-size:13px;font-weight:600;color:#71717A;padding:0 0 10px;">Notes from the studio</td></tr>
<tr><td style="font-family:${F};font-size:26px;line-height:32px;font-weight:600;letter-spacing:-0.6px;color:#08090B;padding:0 0 16px;">${esc(c.headline)}</td></tr>
${paras.map((p) => `<tr><td style="font-family:${F};font-size:16px;line-height:26px;color:#3F3F46;padding:0 0 16px;">${esc(p).replace(/\n/g, '<br>')}</td></tr>`).join('')}
${cta}
</table></td></tr>
<tr><td style="padding:22px 32px;font-family:${F};font-size:12px;line-height:18px;color:#71717A;">
You’re receiving this because you subscribed to Hectyk’s newsletter on hectyk.com.<br>
<a href="${esc(unsubUrl)}" style="color:#52525B;text-decoration:underline;">Unsubscribe</a>&nbsp;·&nbsp;<a href="${esc(env.APP_URL)}/legal/privacy" style="color:#52525B;text-decoration:underline;">Privacy Policy</a><br>
Hectyk, Jamaica.${contact ? ` Questions? <a href="mailto:${esc(contact)}" style="color:#52525B;">${esc(contact)}</a>` : ''}
</td></tr></table></td></tr></table></body></html>`;
  const text = [`Notes from the studio`, '', c.headline, '', ...paras.flatMap((p) => [p, '']), ...(cta ? [`${c.ctaLabel}: ${c.ctaUrl}`, ''] : []), '---',
    'You’re receiving this because you subscribed to Hectyk’s newsletter on hectyk.com.', `Unsubscribe: ${unsubUrl}`, 'Hectyk, Jamaica.'].join('\n');
  return { html, text };
}

const message = (to: string, subscriberId: string, c: IssueContent) => {
  const unsub = unsubscribeUrl(subscriberId);
  const { html, text } = renderNewsletter(c, unsub);
  return {
    from: env.EMAIL_FROM!, to, subject: c.subject, html, text, replyTo: teamAddress() ?? undefined,
    headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
};

export const WELCOME: IssueContent = {
  subject: 'You’re on the list',
  headline: 'Thanks for subscribing.',
  body: 'You’ll get occasional notes from the Hectyk studio: practical writing on design, performance and AI for growing businesses, and the odd look at what we’re building.\n\nWe only send something when it’s worth reading. You can unsubscribe any time with the link below.',
  ctaLabel: 'Visit hectyk.com', ctaUrl: env.APP_URL,
};

/** Welcome email, once per subscription. Never throws. */
export async function sendWelcome(subscriberId: string, email: string) {
  if (!newsletterEmailReady()) return;
  try {
    const { error } = await resend!.emails.send(message(email, subscriberId, WELCOME), { idempotencyKey: `newsletter-welcome-${subscriberId}-${Date.now() >> 26}` });
    if (!error) await Subscriber.updateOne({ _id: subscriberId }, { welcomedAt: new Date() });
    else logger.error({ source: 'newsletter', message: error.message });
  } catch (e) { logger.error({ source: 'newsletter', message: e instanceof Error ? e.message : String(e) }); }
}

/** A test copy to one address (its unsubscribe link is inert: it isn't a subscriber id). */
export async function sendTest(to: string, c: IssueContent) {
  if (!newsletterEmailReady()) return { ok: false as const, error: 'Emails are not set up on the server' };
  const { error } = await resend!.emails.send({ ...message(to, 'test', c), subject: `[Test] ${c.subject}` });
  return error ? { ok: false as const, error: error.message } : { ok: true as const };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sends an issue to every subscriber in batches of 100 (one Resend request each), recording the outcome. Runs in the background. */
export async function deliverIssue(issueId: string) {
  const issue = await NewsletterIssue.findById(issueId);
  if (!issue) return;
  const content: IssueContent = { subject: issue.subject, headline: issue.headline, body: issue.body, ctaLabel: issue.ctaLabel ?? undefined, ctaUrl: issue.ctaUrl ?? undefined };
  let accepted = 0, failed = 0;
  try {
    const subs = await Subscriber.find({ status: { $ne: 'unsubscribed' } }).select('email').lean();
    issue.recipients = subs.length;
    await issue.save();
    for (let i = 0; i < subs.length; i += 100) {
      const chunk = subs.slice(i, i + 100);
      try {
        const { data, error } = await resend!.batch.send(chunk.map((s) => message(s.email, String(s._id), content)), { idempotencyKey: `newsletter-${issueId}-${i}` });
        if (error) failed += chunk.length; else accepted += data?.data?.length ?? chunk.length;
      } catch { failed += chunk.length; }
      await NewsletterIssue.updateOne({ _id: issueId }, { accepted, failed });
      if (i + 100 < subs.length) await pause(600); // stay under Resend's default 2 requests/second
    }
    await NewsletterIssue.updateOne({ _id: issueId }, { status: failed && !accepted ? 'failed' : 'sent', sentAt: new Date(), accepted, failed });
  } catch (e) {
    logger.error({ source: 'newsletter', message: e instanceof Error ? e.message : String(e) });
    await NewsletterIssue.updateOne({ _id: issueId }, { status: 'failed', accepted, failed }).catch(() => {});
  }
}
