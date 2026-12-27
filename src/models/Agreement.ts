import { Schema, model } from 'mongoose';

/** How a client told us, when an admin records it for them. */
export const RECORD_METHODS = ['paper', 'email', 'in-person', 'phone'] as const;

/**
 * Someone agreed to a version of the Terms and Privacy Policy. One per person per version, and never changed afterwards, except
 * that `ip`, `userAgent` and `note` are removed when the account's contact details are (services/accounts.ts).
 *
 * `recorded` is not the person's own click: an admin wrote down that they agreed another way. Wherever it is shown, it says so.
 */
const agreementSchema = new Schema(
  {
    clerkUserId: { type: String, required: true },
    version: { type: String, required: true },
    how: { type: String, enum: ['sign-up', 'portal', 'app', 'recorded'], required: true }, // the sign-up form, the portal's pop-up, the staff app (our own team), or written down by an admin
    at: { type: Date, required: true }, // recorded: the day they agreed, not the day it was written down
    ip: String,
    userAgent: String,
    // Only on `recorded`:
    method: { type: String, enum: RECORD_METHODS },
    note: { type: String, maxlength: 500 }, // where the proof is
    recordedBy: String,
    recordedAt: Date,
  },
  { versionKey: false },
);
agreementSchema.index({ clerkUserId: 1, version: 1 }, { unique: true });
export const Agreement = model('Agreement', agreementSchema);

/**
 * Someone pressed Sign out on the pop-up instead of agreeing to that version. One per person per version, with how often. It isn't a
 * refusal for good: they are asked again next time, and an Agreement saved later stands beside it.
 */
const signedOutSchema = new Schema(
  {
    clerkUserId: { type: String, required: true },
    version: { type: String, required: true },
    firstAt: { type: Date, required: true },
    lastAt: { type: Date, required: true },
    times: { type: Number, required: true },
  },
  { versionKey: false },
);
signedOutSchema.index({ clerkUserId: 1, version: 1 }, { unique: true });
export const LegalSignOut = model('LegalSignOut', signedOutSchema);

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
