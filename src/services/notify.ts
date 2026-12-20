import { EmailLog } from '../models/EmailLog.js';
import { Preference } from '../models/Work.js';
import { sendTemplate, type SendResult } from './email.js';

export type EmailCategory = 'updates' | 'meetings' | 'invoices';

/**
 * Which templates a person may switch off in Settings (portal "Email" choices). Anything not listed is always sent:
 * security mail, receipts (paid, refund), an issued invoice, a failed payment, replies to their own support request.
 */
export const OPTIONAL_TEMPLATES: Record<string, EmailCategory> = {
  'project-created': 'updates', status: 'updates', milestone: 'updates', action: 'updates', launched: 'updates',
  handover: 'updates', file: 'updates', member: 'updates',
  'meeting-confirm': 'meetings', 'meeting-cancel': 'meetings', 'meeting-reminder': 'meetings',
  'due-soon': 'invoices', overdue: 'invoices',
};

/** True when the person turned this kind of email off. Unknown person or no saved choice => they get it (the default is on). */
export async function optedOut(recipientId: string | undefined, template: string): Promise<boolean> {
  const category = OPTIONAL_TEMPLATES[template];
  if (!recipientId || !category) return false;
  const p = await Preference.findOne({ clerkUserId: recipientId }).select('emails').lean();
  return p?.emails?.[category] === false;
}

/**
 * Sends a template for a real application event and records the outcome. `dedupeKey` identifies the event
 * (e.g. "paid-<orderId>"): a repeat call with the same key is a no-op, and it doubles as the Resend idempotency key.
 * `recipientId` (the recipient's Clerk id) lets their email choices apply; pass it whenever the recipient is a portal user.
 * Never throws: a mail problem must not undo the business action that triggered it.
 */
export async function notify(opts: { to: string; template: string; data: Record<string, string>; dedupeKey: string; recipientId?: string }): Promise<SendResult> {
  try {
    if (await EmailLog.exists({ dedupeKey: opts.dedupeKey, status: 'accepted' })) return { status: 'skipped', reason: 'already sent' };
    const r: SendResult = (await optedOut(opts.recipientId, opts.template))
      ? { status: 'skipped', reason: 'opted out' }
      : await sendTemplate({ to: opts.to, template: opts.template, data: opts.data, idempotencyKey: opts.dedupeKey });
    await EmailLog.updateOne(
      { dedupeKey: opts.dedupeKey },
      { $set: { template: opts.template, to: opts.to, status: r.status, providerId: r.status === 'accepted' ? r.providerId : undefined, error: r.status === 'failed' ? r.error : r.status === 'skipped' ? r.reason : undefined } },
      { upsert: true },
    );
    return r;
  } catch (e) {
    return { status: 'failed', error: e instanceof Error ? e.message : String(e) };
  }
}

export const money = (minor: number, currency: string) =>
  new Intl.NumberFormat('en', { style: 'currency', currency }).format(minor / 100);
export const day = (d: Date) => new Intl.DateTimeFormat('en', { dateStyle: 'long', timeZone: 'UTC' }).format(d);
