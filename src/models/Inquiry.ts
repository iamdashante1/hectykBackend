import { Schema, model } from 'mongoose';
import { INQUIRY_SOURCES } from '../schemas/public.js';

const inquirySchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
    subject: { type: String, enum: ['general', 'website', 'ai', 'strategy', 'partnership', 'existing', 'other'] },
    source: { type: String, enum: INQUIRY_SOURCES }, // how they heard about us, if they said
    message: { type: String, required: true, trim: true, maxlength: 5000 },
    consent: { type: Boolean, required: true },
    // Set when the sender was signed in; never taken from the request body.
    clerkUserId: { type: String },
    banned: Boolean, // they were banned when they wrote (services/bans.ts)
    // Staff workflow (admin app). Existing documents without a status read as "new".
    status: { type: String, enum: ['new', 'replied', 'converted', 'archived'], default: 'new', index: true },
    notes: { type: [new Schema({ body: { type: String, required: true, trim: true, maxlength: 2000 }, by: { type: String, required: true }, at: { type: Date, default: Date.now } }, { _id: false })], default: [] },
    // Internal email to the team.
    notification: {
      status: { type: String, enum: ['pending', 'accepted', 'skipped', 'failed'], default: 'pending' },
      providerId: String, // Resend id: proves Resend accepted the request, not that it was delivered
      error: String,
    },
    // Auto-reply to the sender.
    acknowledgement: {
      status: { type: String, enum: ['pending', 'accepted', 'skipped', 'failed'], default: 'pending' },
      providerId: String,
      error: String,
    },
  },
  { timestamps: true },
);
inquirySchema.index({ createdAt: -1 });
inquirySchema.index({ email: 1, createdAt: -1 });

export const Inquiry = model('Inquiry', inquirySchema);
