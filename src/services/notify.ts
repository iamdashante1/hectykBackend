import { HttpError } from '../lib/errors.js';
import { Closure } from '../models/Closure.js';
import { EmailLog, NEVER_AGAIN } from '../models/EmailLog.js';
import { Preference } from '../models/Work.js';
import type { Sender } from '../schemas/projectEmails.js';
import { mayEmail } from './bans.js';
import { sendTemplate, type SendResult } from './email.js';
import { personOf } from './orgs.js';

export type EmailCategory = 'updates' | 'meetings' | 'invoices';

/**
 * Which templates a person may switch off in Settings (portal "Email" choices). Anything not listed is always sent:
 * security mail, receipts (paid, refund), an issued invoice, a failed payment, replies to their own support request.
 */
export const OPTIONAL_TEMPLATES: Record<string, EmailCategory> = {
  'project-created': 'updates', status: 'updates', milestone: 'updates', action: 'updates', launched: 'updates',
  handover: 'updates', file: 'updates', member: 'updates', kickoff: 'updates', 'design-review': 'updates', 'design-approved': 'updates',
  revision: 'updates', timeline: 'updates', 'final-review': 'updates', feedback: 'updates', 'thank-you': 'updates', renewal: 'invoices',
  'meeting-confirm': 'meetings', 'meeting-moved': 'meetings', 'meeting-follow': 'meetings', 'meeting-cancel': 'meetings', 'meeting-reminder': 'meetings',
  'due-soon': 'invoices', overdue: 'invoices',
};

/** True when the person turned this kind of email off, or is deleting their account. Unknown person or no saved choice => they get it (the default is on). */
export async function optedOut(recipientId: string | undefined, template: string): Promise<boolean> {
  const category = OPTIONAL_TEMPLATES[template];
  if (!recipientId || !category) return false;
  if (await Closure.exists({ clerkUserId: recipientId })) return true; // they are deleting their account
  const p = await Preference.findOne({ clerkUserId: recipientId }).select('emails').lean();
  return p?.emails?.[category] === false;
}

/**
 * Sends a template for a real application event and records the outcome. `dedupeKey` identifies the event
 * (e.g. "paid-<orderId>"): a repeat call with the same key is a no-op, and it doubles as the Resend idempotency key.
 * `recipientId` (the recipient's Clerk id) lets their email choices apply; pass it whenever the recipient is a portal user.
 * Never throws: a mail problem must not undo the business action that triggered it.
 */
export async function notify(opts: { to: string; template: string; data: Record<string, string>; dedupeKey: string; recipientId?: string; replyTo?: string; sender?: Sender }): Promise<SendResult> {
  try {
    if (await EmailLog.exists({ dedupeKey: opts.dedupeKey, status: 'accepted' })) return { status: 'skipped', reason: 'already sent' };
    const person = opts.recipientId && (await personOf(opts.recipientId)); // an organization's mail goes by its owner's choices
    const r: SendResult = (await optedOut(person, opts.template))
      ? { status: 'skipped', reason: 'opted out' }
      : !(await mayEmail(opts.to, opts.recipientId, opts.template)) ? { status: 'skipped', reason: 'banned' }
      : await sendTemplate({ to: opts.to, template: opts.template, data: opts.data, ...(opts.replyTo ? { replyTo: opts.replyTo } : {}), ...(opts.sender ? { sender: opts.sender } : {}), idempotencyKey: opts.dedupeKey, logged: true });
    const gone = r.status === 'accepted' || (r.status === 'skipped' && r.reason === 'opted out') || NEVER_AGAIN.test(opts.template);
    await EmailLog.updateOne(
      { dedupeKey: opts.dedupeKey },
      { $set: { template: opts.template, to: opts.to, status: r.status, providerId: r.status === 'accepted' ? r.providerId : undefined, error: r.status === 'failed' ? r.error : r.status === 'skipped' ? r.reason : undefined, ...(person ? { recipientId: person } : {}), ...(gone ? {} : { retry: { data: opts.data, replyTo: opts.replyTo, sender: opts.sender } }) }, ...(gone ? { $unset: { retry: 1, ...(r.status === 'accepted' ? { error: 1 } : {}) } } : {}) },
      { upsert: true },
    );
    return r;
  } catch (e) {
    return { status: 'failed', error: e instanceof Error ? e.message : String(e) };
  }
}

/** For emails a person sends by pressing a button: they are told plainly when it didn't go. An opt-out is reported, not an error. */
export function sentOrThrow(r: SendResult): { status: 'accepted' } | { status: 'opted_out' } {
  if (r.status === 'accepted') return { status: 'accepted' };
  if (r.status === 'failed') throw new HttpError(502, 'email_failed', 'The email could not be sent. Please try again.');
  if (r.reason === 'already sent') throw new HttpError(409, 'already_sent', 'This email was already sent');
  if (r.reason === 'opted out') return { status: 'opted_out' };
  if (r.reason === 'banned') throw new HttpError(409, 'client_banned', 'This client is banned, so nothing was sent.');
  throw new HttpError(503, 'not_configured', 'Email is not set up on the server');
}

export const money = (minor: number, currency: string) =>
  new Intl.NumberFormat('en', { style: 'currency', currency }).format(minor / 100);
export { day } from '../lib/dates.js';
