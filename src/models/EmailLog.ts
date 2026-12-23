import { Schema, model } from 'mongoose';

/** What became of an email after Resend took it, worst last. A later, better-sounding event never hides a worse one. */
export const DELIVERY = ['delayed', 'delivered', 'failed', 'bounced', 'complained'] as const;
export type Delivery = (typeof DELIVERY)[number];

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
