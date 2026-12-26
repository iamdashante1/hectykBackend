import { Schema, model } from 'mongoose';

/**
 * Someone agreed to a version of the Terms and Privacy Policy. One per person per version, and never changed afterwards, except
 * that `ip` and `userAgent` are removed when the account's contact details are (services/accounts.ts).
 */
const agreementSchema = new Schema(
  {
    clerkUserId: { type: String, required: true },
    version: { type: String, required: true },
    how: { type: String, enum: ['sign-up', 'portal'], required: true }, // the box on the sign-up form, or the portal's pop-up
    at: { type: Date, required: true },
    ip: String,
    userAgent: String,
  },
  { versionKey: false },
);
agreementSchema.index({ clerkUserId: 1, version: 1 }, { unique: true });
export const Agreement = model('Agreement', agreementSchema);

/** A big change (catalog/legal.json) and where its announcement has got to. Clients hear about it only once it is approved. */
const legalNoticeSchema = new Schema(
  {
    _id: { type: String, required: true }, // the version
    askedAt: Date, // when the admins were told it is waiting
    approvedAt: Date,
    approvedBy: String,
    finishedAt: Date, // when everyone had been emailed
  },
  { versionKey: false },
);
export const LegalNotice = model('LegalNotice', legalNoticeSchema);
