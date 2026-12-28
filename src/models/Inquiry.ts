import { Schema, model } from 'mongoose';
import { INQUIRY_SOURCES } from '../schemas/public.js';

/** form: the website's contact form. The rest are added by the team in the app. We don't contact people first (Data Protection Act, section 10). */
export const LEAD_ORIGINS = ['form', 'contacted_us', 'referral', 'partner'] as const;
const fromForm = function (this: { origin?: string | null }) { return !this.origin || this.origin === 'form'; };

const inquirySchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    email: { type: String, required: fromForm, trim: true, lowercase: true, maxlength: 254 },
    subject: { type: String, enum: ['general', 'website', 'ai', 'strategy', 'partnership', 'existing', 'other'] },
    source: { type: String, enum: INQUIRY_SOURCES }, // how they heard about us, if they said
    message: { type: String, required: fromForm, trim: true, maxlength: 5000 },
    consent: { type: Boolean, required: fromForm }, // the form's tick. For one a client or partner sent: they asked us to contact them
    origin: { type: String, enum: LEAD_ORIGINS, default: 'form' }, // missing on older ones: the form
    phone: { type: String, trim: true, maxlength: 40 },
    company: { type: String, trim: true, maxlength: 120 },
    partnerName: { type: String, trim: true, maxlength: 120 }, // origin partner: who sent them
    followUpAt: Date,
    followedUpAt: Date, // when staff were reminded (jobs/leadReminders.ts); a new date clears it
    lostReason: { type: String, trim: true, maxlength: 300 },
    createdBy: String,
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
inquirySchema.index({ followUpAt: 1 }, { sparse: true });
inquirySchema.index({ email: 1, createdAt: -1 });

export const Inquiry = model('Inquiry', inquirySchema);
