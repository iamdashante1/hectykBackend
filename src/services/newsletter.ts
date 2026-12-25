import { createHmac, timingSafeEqual } from 'node:crypto';
import type { HydratedDocument, InferSchemaType } from 'mongoose';
import { Resend } from 'resend';
import { env } from '../config/env.js';
import { renderEmail } from '../email/templates.js';
import { apiUrl } from '../lib/tokens.js';
import { Ban } from '../models/Ban.js';
import { Closure } from '../models/Closure.js';
import { hashEmail } from './bans.js';
import { Notification } from '../models/Desk.js';
import { NEWSLETTER_HOSTS, NewsletterIssue, Subscriber } from '../models/Subscriber.js';
import { Preference } from '../models/Work.js';
import type { Draft } from '../schemas/admin.js';
import { teamAddress } from './email.js';
import { getUserEmail } from './identity.js';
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

export const paragraphs = (body: string) => body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);

export type IssueContent = Omit<Draft, 'audience'> & { number?: number | null; date?: Date };
const NAME = (h: string) => h[0]!.toUpperCase() + h.slice(1);
/** The mascots take turns when nobody was picked. */
export const hostFor = (number: number) => NEWSLETTER_HOSTS[(number - 1) % NEWSLETTER_HOSTS.length]!;

export const SITE_REASON = 'You’re receiving this because you subscribed to Hectyk’s newsletter on hectyk.com.';
export const ACCOUNT_REASON = 'You’re receiving this because you have a Hectyk client account. You can turn it off here, or in your account settings.';

/**
 * One issue as an email (design: email-templates/emails.js "newsletter"), or as the page behind "Read online" when there is
 * no unsubscribe link to give. Sections the issue doesn't have are left out by the template.
 */
export function renderNewsletter(c: IssueContent, unsubUrl: string, opts: { viewUrl?: string; reason?: string } = {}) {
  const data: Record<string, string> = {
    issue_subject: c.subject ?? '', issue_headline: c.headline ?? '', issue_preview: c.preview || (paragraphs(c.body ?? '')[0] ?? '').replace(/^[#>] /, '').slice(0, 140),
    unsubscribe_url: unsubUrl, view_url: opts.viewUrl ?? '', subscribed_why: unsubUrl ? opts.reason ?? SITE_REASON : '',
    host_line: c.hostLine ?? '', tip_title: c.tipTitle ?? '', tip_intro: c.tipIntro ?? '', question: c.question ?? '', ask: c.ask ?? '', ps: c.ps ?? '',
    read_more_label: c.ctaLabel ?? '', read_more_url: c.ctaUrl ?? '',
  };
  if (c.number) data.issue_label = `Issue ${c.number} · ${new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'America/Jamaica' }).format(c.date ?? new Date())}`;
  if (c.host && c.hostLine) { data.host_name = NAME(c.host); data.host_url = apiUrl(`/email/host-${c.host}.png`) ?? ''; }
  paragraphs(c.body ?? '').forEach((p, i) => {
    const kind = p.startsWith('# ') ? 'heading' : p.startsWith('> ') ? 'quote' : '';
    data[`body_${i + 1}`] = kind ? p.slice(2).trim() : p;
    if (kind) data[`body_${i + 1}_is`] = kind;
  });
  c.tipSteps?.filter(Boolean).forEach((t, i) => { data[`tip_${i + 1}`] = t; });
  paragraphs(c.answer ?? '').forEach((p, i) => { data[`answer_${i + 1}`] = p; });
  c.links?.filter((l) => l.title && l.url).forEach((l, i) => { data[`read_${i + 1}_title`] = l.title; data[`read_${i + 1}_text`] = l.text; data[`read_${i + 1}_url`] = l.url; });
  const count = [c.hostLine, c.body, c.tipIntro, ...(c.tipSteps ?? []), c.question, c.answer].join(' ').split(/\s+/).length;
  if (count > 250) data.read_time = `${Math.round(count / 220)} minute read`;
  return renderEmail('newsletter', data, { defaults: { privacy_url: `${env.APP_URL.replace(/\/$/, '')}/legal/privacy`, team_email: teamAddress() ?? '' }, allowHttp: env.NODE_ENV !== 'production' });
}

/** "Read online": public once an issue is sent. Before that only with the preview key, which staff get from the app. */
const previewKey = (id: string) => createHmac('sha256', secret()).update(`preview:${id}`).digest('base64url').slice(0, 32);
export const previewValid = (id: string, key: unknown) => { const a = Buffer.from(typeof key === 'string' ? key : ''), b = Buffer.from(previewKey(id)); return !!secret() && a.length === b.length && timingSafeEqual(a, b); };
export const viewUrl = (id: string) => apiUrl(`/api/newsletter/issues/${id}`) ?? undefined;
export const previewUrl = (id: string) => (apiUrl('') === null ? undefined : `${viewUrl(id)}?key=${previewKey(id)}`);

type Issue = HydratedDocument<InferSchemaType<typeof NewsletterIssue.schema>>;
const str = (v: string | null | undefined) => v ?? undefined;
export const contentOf = (i: Issue): IssueContent => ({
  subject: i.subject, headline: i.headline, body: i.body, preview: str(i.preview), ctaLabel: str(i.ctaLabel), ctaUrl: str(i.ctaUrl), host: i.host ?? undefined, hostLine: str(i.hostLine),
  tipTitle: str(i.tipTitle), tipIntro: str(i.tipIntro), tipSteps: [...i.tipSteps], question: str(i.question), answer: str(i.answer),
  links: i.links.map((l) => ({ title: l.title ?? '', text: l.text ?? '', url: l.url ?? '' })), ask: str(i.ask), ps: str(i.ps), number: i.number, date: i.sentAt ?? i.sendAt ?? undefined,
});

/** `issue` marks the email, so Resend's delivery events can be counted against it (services/emailEvents.ts). */
const message = (to: string, subscriberId: string, c: IssueContent, opts: { viewUrl?: string; reason?: string; issue?: string } = {}) => {
  const unsub = unsubscribeUrl(subscriberId);
  const { subject, html, text } = renderNewsletter(c, unsub, opts);
  return {
    from: env.EMAIL_FROM!, to, subject, html, text, replyTo: teamAddress() ?? undefined,
    headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    tags: [{ name: 'newsletter', value: opts.issue ?? 'other' }],
  };
};

export const WELCOME: IssueContent = {
  subject: 'You’re on the list',
  headline: 'Thanks for subscribing',
  host: 'nimbus',
  hostLine: 'Lovely to meet you. I look after the door here. Each issue has a different one of us in charge, so you’ll meet the others soon.',
  body: 'You’ll get occasional notes from the Hectyk studio: practical writing on design, performance and AI for growing businesses, and the odd look at what we’re building.\n\nWe only send something when it’s worth reading. You can unsubscribe any time with the link below.',
  ctaLabel: 'Visit hectyk.com', ctaUrl: env.APP_URL.startsWith('https://') ? env.APP_URL : 'https://hectyk.com',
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
const STALLED_MS = 10 * 60_000;

/** Whether another issue is being sent right now. One at a time, so two sends never compete for Resend's rate limit. */
export const sendingNow = (except?: string) => NewsletterIssue.exists({ status: 'sending', ...(except ? { _id: { $ne: except } } : {}) });

/** Takes an issue from draft, scheduled or failed to sending, once: two people (or two servers) can't both start it. */
export async function startIssue(id: string, from: ('draft' | 'scheduled' | 'failed')[]) {
  const number = (await NewsletterIssue.countDocuments({ status: 'sent' })) + 1;
  const issue = await NewsletterIssue.findOneAndUpdate(
    { _id: id, status: { $in: from } },
    { $set: { status: 'sending', number, accepted: 0, failed: 0, delivered: 0, bounced: 0, complained: 0 }, $unset: { cursor: 1, sendAt: 1 } },
    { returnDocument: 'after' },
  );
  if (issue && !issue.host) { issue.host = hostFor(number); await issue.save(); }
  return issue;
}

const audienceFilter = (a: string | null | undefined) => ({ status: { $ne: 'unsubscribed' as const }, ...(a === 'clients' ? { clerkUserId: { $exists: true } } : a === 'readers' ? { clerkUserId: { $exists: false } } : {}) });
export const audienceSizes = async () => {
  const [all, clients] = await Promise.all([Subscriber.countDocuments(audienceFilter('all')), Subscriber.countDocuments(audienceFilter('clients'))]);
  return { all, clients, readers: all - clients };
};

/**
 * Sends an issue to its audience in batches of 100 (one Resend request each). Runs in the background and records how far it
 * got after every batch, so a restart carries on after the last person handled (jobs/newsletterIssues.ts).
 */
export async function deliverIssue(issueId: string) {
  const issue = await NewsletterIssue.findOne({ _id: issueId, status: 'sending' });
  if (!issue) return;
  const content = contentOf(issue), view = viewUrl(issueId);
  const leaving = [...await Closure.distinct('clerkUserId'), ...await Ban.distinct('clerkUserId')]; // deleting their account, or banned
  const stopped = new Set(await Ban.distinct('emailHashes'));
  const filter = { ...audienceFilter(issue.audience), ...(leaving.length ? { $nor: [{ clerkUserId: { $in: leaving } }] } : {}) };
  let { accepted, failed } = issue, cursor = issue.cursor ?? undefined;
  try {
    if (!cursor) await NewsletterIssue.updateOne({ _id: issueId }, { recipients: await Subscriber.countDocuments(filter) });
    for (;;) {
      const chunk = await Subscriber.find({ ...filter, ...(cursor ? { _id: { $gt: cursor } } : {}) }).sort({ _id: 1 }).limit(100).select('email clerkUserId').lean();
      if (!chunk.length) break;
      const going = stopped.size ? chunk.filter((s) => !stopped.has(hashEmail(s.email))) : chunk;
      if (going.length) try {
        const { data, error } = await resend!.batch.send(going.map((s) => message(s.email, String(s._id), content, { issue: issueId, viewUrl: view, reason: s.clerkUserId ? ACCOUNT_REASON : undefined })), { idempotencyKey: `newsletter-${issueId}-${chunk[0]!._id}` });
        if (error) { failed += going.length; logger.error({ source: 'newsletter', message: error.message }); } else accepted += data?.data?.length ?? going.length;
      } catch (e) { failed += going.length; logger.error({ source: 'newsletter', message: e instanceof Error ? e.message : String(e) }); }
      cursor = String(chunk.at(-1)!._id);
      await NewsletterIssue.updateOne({ _id: issueId }, { accepted, failed, cursor });
      if (chunk.length < 100) break;
      await pause(600); // stay under Resend's default 2 requests/second
    }
    const status = failed && !accepted ? 'failed' : 'sent';
    await NewsletterIssue.updateOne({ _id: issueId }, { status, ...(status === 'sent' ? { sentAt: new Date() } : {}), accepted, failed });
    if (status === 'sent') await ringBells(issueId);
  } catch (e) {
    logger.error({ source: 'newsletter', message: e instanceof Error ? e.message : String(e) });
    // Some copies are out: it counts as sent, so nobody can send it to the same people again.
    await NewsletterIssue.updateOne({ _id: issueId }, { status: accepted ? 'sent' : 'failed', ...(accepted ? { sentAt: new Date() } : {}), accepted, failed }).catch(() => {});
  }
}

/** Tells portal accounts in the notification bell, except those who switched that off. Email off doesn't mean bell off. */
async function ringBells(issueId: string) {
  const issue = await NewsletterIssue.findOneAndUpdate({ _id: issueId, notifiedAt: { $exists: false }, audience: { $ne: 'readers' } }, { notifiedAt: new Date() });
  if (!issue) return;
  const people = await Subscriber.find({ clerkUserId: { $exists: true } }).select('clerkUserId').lean();
  const off = new Set((await Preference.find({ 'inbox.newsletter': false }).select('clerkUserId').lean()).map((p) => p.clerkUserId));
  const rows = people.filter((p) => !off.has(p.clerkUserId!)).map((p) => ({ clerkUserId: p.clerkUserId!, title: `New issue: ${issue.headline}`.slice(0, 200), body: 'Notes from the studio, our newsletter.', url: viewUrl(issueId) }));
  if (rows.length) await Notification.insertMany(rows, { ordered: false });
}

/** Called by the job every minute: sends what is due, and picks up a send a restart interrupted. */
export async function sendDueIssues(now = new Date()) {
  const stuck = await NewsletterIssue.findOneAndUpdate({ status: 'sending', updatedAt: { $lt: new Date(now.getTime() - STALLED_MS) } }, { $set: { updatedAt: now } }, { timestamps: false });
  if (stuck) { await deliverIssue(stuck.id); return `resumed "${stuck.subject}"`; }
  if (await sendingNow()) return '';
  const due = await NewsletterIssue.findOne({ status: 'scheduled', sendAt: { $lte: now } }).sort({ sendAt: 1 }).select('_id');
  const issue = due && await startIssue(due.id, ['scheduled']);
  if (!issue) return '';
  await deliverIssue(issue.id);
  return `sent "${issue.subject}"`;
}

// ---------- portal accounts ----------
/** A new account gets the newsletter unless its address already said no. Never re-subscribes anyone. */
export async function subscribeAccount(clerkUserId: string, email: string) {
  const address = email.toLowerCase();
  if (await Subscriber.exists({ clerkUserId })) return;
  await Subscriber.updateOne({ email: address }, { $set: { clerkUserId }, $setOnInsert: { status: 'subscribed' } }, { upsert: true });
}

/** The person's email choice: true or false, or null when they were never asked and never subscribed. */
export async function newsletterChoice(clerkUserId: string): Promise<boolean | null> {
  const s = await Subscriber.findOne({ clerkUserId }).select('status').lean();
  return s ? s.status !== 'unsubscribed' : null;
}

/** Settings → Notifications. False when they want it and we have no address to send it to. */
export async function chooseNewsletter(clerkUserId: string, on: boolean): Promise<boolean> {
  const set = on ? { $set: { status: 'subscribed' as const }, $unset: { unsubscribedAt: 1 as const, stoppedBy: 1 as const } } : { $set: { status: 'unsubscribed' as const, unsubscribedAt: new Date() } };
  if ((await Subscriber.updateOne({ clerkUserId }, set)).matchedCount) return true;
  const email = await getUserEmail(clerkUserId);
  if (!email) return !on;
  await Subscriber.updateOne({ email: email.toLowerCase() }, { ...set, $set: { ...set.$set, clerkUserId } }, { upsert: true });
  return true;
}

/** They changed their sign-in address: the newsletter follows, unless the new address has its own record. */
export async function moveSubscription(clerkUserId: string, email: string) {
  const address = email.toLowerCase();
  if (await Subscriber.exists({ email: address })) return;
  await Subscriber.updateOne({ clerkUserId, email: { $ne: address } }, { email: address });
}
