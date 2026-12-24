import { HttpError, notFound } from '../lib/errors.js';
import { EmailLog, NEVER_AGAIN } from '../models/EmailLog.js';
import type { Sender } from '../schemas/projectEmails.js';
import { deliver, readSent } from './email.js';
import { notify, optedOut, sentOrThrow } from './notify.js';

interface Row { template: string; status: string; error?: string | null; providerId?: string | null; delivery?: string | null; retry?: unknown }

/** Whether the app offers to send it again. Someone who turned these off, or marked one as spam, isn't sent another. */
export const canResend = (e: Row) => !NEVER_AGAIN.test(e.template) && e.error !== 'opted out' && e.delivery !== 'complained' && (e.status === 'accepted' ? !!e.providerId : !!e.retry);

/**
 * Sends an email from the log once more, to the same address and from the same one. One that arrived is copied word for word from
 * Resend and logged as its own email. One that never went is tried again under its own key, so nothing automatic sends it twice.
 */
export async function resendEmail(id: string) {
  const e = await EmailLog.findById(id).select('+retry').lean();
  if (!e) throw notFound('Email');
  if (!canResend(e)) throw new HttpError(409, 'cannot_resend', e.error === 'opted out' ? 'They turned this kind of email off' : e.delivery === 'complained' ? 'They marked this as spam, so it can’t be sent again' : 'This email can’t be sent again');
  if (e.status !== 'accepted') {
    const r = e.retry as { data: Record<string, string>; replyTo?: string; sender?: Sender };
    return { result: sentOrThrow(await notify({ to: e.to, template: e.template, data: r.data, dedupeKey: e.dedupeKey!, recipientId: e.recipientId ?? undefined, replyTo: r.replyTo, sender: r.sender })), email: e };
  }
  if (await optedOut(e.recipientId ?? undefined, e.template)) return { result: { status: 'opted_out' as const }, email: e };
  // A second tap within the minute is the same request, not a third email.
  const minute = Math.floor(Date.now() / 60_000), key = (m: number) => `resend-${id}-${m}`;
  if (await EmailLog.exists({ dedupeKey: { $in: [key(minute), key(minute - 1)] }, status: 'accepted' })) throw new HttpError(409, 'already_sent', 'You just sent this again. Wait a minute or two before sending another');
  const mail = await readSent(e.providerId!).catch(() => { throw new HttpError(502, 'email_failed', 'Couldn’t get this email back from Resend. Please try again.'); });
  if (!mail) throw new HttpError(410, 'too_old', 'Resend no longer has this email. Write a new one instead');
  const r = await deliver({ ...mail, to: e.to, idempotencyKey: key(minute), logged: true });
  await EmailLog.updateOne({ dedupeKey: key(minute) }, { $set: { template: e.template, to: e.to, status: r.status, recipientId: e.recipientId, providerId: r.status === 'accepted' ? r.providerId : undefined, error: r.status === 'failed' ? r.error : r.status === 'skipped' ? r.reason : undefined } }, { upsert: true });
  return { result: sentOrThrow(r), email: e };
}
