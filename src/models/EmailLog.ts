import { Schema, model } from 'mongoose';

/** What became of an email after Resend took it, worst last. A later, better-sounding event never hides a worse one. */
export const DELIVERY = ['delayed', 'delivered', 'failed', 'bounced', 'complained'] as const;
export type Delivery = (typeof DELIVERY)[number];

/** Never sent a second time, and nothing is kept to do so: codes and sign-in alerts are out of date at once, and a test has its own button. */
export const NEVER_AGAIN = /^(clerk:|test$)|^(verify|reset|signin|pw-changed|email-changed)$/;

// What we asked Resend to send. `accepted` means Resend took the request, NOT that it reached the inbox: `delivery` says that,
// once Resend's webhook has told us (services/emailEvents.ts).
const emailLogSchema = new Schema(
  {
    template: { type: String, required: true },
    to: { type: String, required: true },
    dedupeKey: { type: String, unique: true, sparse: true },
    status: { type: String, enum: ['accepted', 'skipped', 'failed'], required: true },
    providerId: { type: String, index: { sparse: true } },
    error: String,
    recipientId: String, // the portal account it went to, so sending it again still respects their email choices
    // Only while it hasn't gone: what's needed to try again. Never read by default, and removed once Resend takes it.
    retry: { type: { data: Schema.Types.Mixed, replyTo: String, sender: String }, _id: false, select: false },
    delivery: { type: String, enum: DELIVERY },
    deliveryAt: Date,
    deliveryNote: { type: String, maxlength: 300 }, // why it bounced or failed, in the mail server's words
  },
  { timestamps: true },
);
emailLogSchema.index({ createdAt: -1 });

export const EmailLog = model('EmailLog', emailLogSchema);

// Resend repeats an event until we answer, so each one is remembered by its id and counted once. Forgotten after 30 days.
const emailEventSchema = new Schema({ _id: { type: String, required: true }, at: { type: Date, default: Date.now, expires: 30 * 86_400 } });
export const EmailEvent = model('EmailEvent', emailEventSchema);
