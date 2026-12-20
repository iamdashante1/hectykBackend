import { Schema, model } from 'mongoose';

// What we asked Resend to send. `accepted` means Resend took the request, NOT that it reached the inbox.
const emailLogSchema = new Schema(
  {
    template: { type: String, required: true },
    to: { type: String, required: true },
    dedupeKey: { type: String, unique: true, sparse: true },
    status: { type: String, enum: ['accepted', 'skipped', 'failed'], required: true },
    providerId: String,
    error: String,
  },
  { timestamps: true },
);

export const EmailLog = model('EmailLog', emailLogSchema);
