import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { DELIVERY, EmailEvent, EmailLog, type Delivery } from '../models/EmailLog.js';
import { NewsletterIssue, Subscriber } from '../models/Subscriber.js';
import { teamAddress } from './email.js';
import { notifyStaff } from './push.js';

/** What Resend tells us after it took an email: delivered, late, bounced, marked as spam. Signed the Svix way. */
const TOLERANCE_S = 5 * 60;
export function signatureValid(body: Buffer, h: { id?: string; timestamp?: string; signature?: string }, secret: string, now = Date.now()) {
  if (!h.id || !h.timestamp || !h.signature || !(Math.abs(now / 1000 - Number(h.timestamp)) <= TOLERANCE_S)) return false;
  const want = createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64')).update(`${h.id}.${h.timestamp}.`).update(body).digest();
  // Several signatures come while a secret is being changed over: any of them will do.
  return h.signature.split(' ').some((s) => {
    const [version, value = ''] = s.split(','), got = Buffer.from(value, 'base64');
    return version === 'v1' && got.length === want.length && timingSafeEqual(got, want);
  });
}

const eventBody = z.object({
  type: z.string(), created_at: z.string().optional(),
  data: z.object({
    email_id: z.string().optional(), to: z.array(z.string()).optional(), tags: z.record(z.string(), z.string()).nullish().catch(undefined),
    bounce: z.object({ type: z.string().optional(), message: z.string().optional() }).nullish(),
    failed: z.object({ reason: z.string().optional() }).nullish(), suppressed: z.object({ message: z.string().optional() }).nullish(),
  }),
});
const STATE: Record<string, Delivery> = {
  'email.delivered': 'delivered', 'email.delivery_delayed': 'delayed', 'email.failed': 'failed', 'email.bounced': 'bounced', 'email.suppressed': 'bounced', 'email.complained': 'complained',
};
/** Sent to addresses strangers type in, where a typo is normal: not worth telling the team about. */
const QUIET = /^(clerk:|test$)|^(verify|reset|signin|pw-changed|email-changed|inquiry-received|welcome)$/;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Records one event. Events we have no use for, and emails we don't know, are fine: Resend must not keep repeating them. */
export async function handleEmailEvent(eventId: string, raw: unknown) {
  const parsed = eventBody.safeParse(raw);
  const state = parsed.success ? STATE[parsed.data.type] : undefined;
  if (!parsed.success || !state) return;
  try { await EmailEvent.create({ _id: eventId }); }
  catch (e) { if ((e as { code?: number }).code === 11000) return; throw e; }
  try { await record(parsed.data, state); }
  catch (e) { await EmailEvent.deleteOne({ _id: eventId }).catch(() => {}); throw e; } // so the repeat counts
}

async function record({ type, created_at, data }: z.infer<typeof eventBody>, state: Delivery) {
  const to = data.to?.[0]?.toLowerCase(), issue = data.tags?.newsletter;
  const note = (data.bounce?.message ?? data.failed?.reason ?? data.suppressed?.message)?.slice(0, 300);

  // An address that doesn't exist, or someone who pressed "spam", gets no more newsletters. Signing up again starts them again.
  const gone = state === 'complained' || type === 'email.suppressed' || data.bounce?.type === 'Permanent';
  if (gone && to) await Subscriber.updateOne({ email: to, status: { $ne: 'unsubscribed' } }, { status: 'unsubscribed', unsubscribedAt: new Date(), stoppedBy: state === 'complained' ? 'complaint' : 'bounce' });

  if (issue) {
    const count = state === 'delivered' ? 'delivered' : state === 'complained' ? 'complained' : state === 'delayed' ? null : 'bounced';
    // Not a change to the issue itself: updatedAt is how a stalled send is noticed.
    if (count && /^[a-f0-9]{24}$/i.test(issue)) await NewsletterIssue.updateOne({ _id: issue }, { $inc: { [count]: 1 } }, { timestamps: false });
    return;
  }
  if (!data.email_id) return;
  const at = new Date(created_at ?? Date.now()), worse = DELIVERY.slice(DELIVERY.indexOf(state));
  const save = () => EmailLog.findOneAndUpdate(
    { providerId: data.email_id, delivery: { $nin: worse } },
    { $set: { delivery: state, deliveryAt: Number.isNaN(at.getTime()) ? new Date() : at, ...(note ? { deliveryNote: note } : {}) } },
    { returnDocument: 'after' },
  );
  let log = await save();
  // The event can arrive before our own note of having sent the email is saved.
  if (!log && data.tags?.log && !(await EmailLog.exists({ providerId: data.email_id }))) { await wait(1500); log = await save(); }
  if (!log) return;
  if ((state === 'bounced' || state === 'failed' || state === 'complained') && !QUIET.test(log.template) && log.to.toLowerCase() !== teamAddress()?.toLowerCase())
    await notifyStaff({ title: state === 'complained' ? `${log.to} marked an email as spam` : `An email didn’t reach ${log.to}`, body: note ?? 'Check the address with them.', url: '/(app)/emails' });
}
