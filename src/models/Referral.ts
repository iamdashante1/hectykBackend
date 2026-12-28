import { type HydratedDocument, type InferSchemaType, Schema, model } from 'mongoose';

/** A client's own link, hectyk.com/r/<code>. An account that takes over another keeps both codes working, so a shared link never dies. */
const linkSchema = new Schema({ account: { type: String, required: true, index: true }, code: { type: String, required: true, unique: true } }, { timestamps: true });
export const ReferralLink = model('ReferralLink', linkSchema);

/**
 * One new client somebody introduced (services/referrals.ts).
 * introduced: they got in touch. signed: they accepted a proposal. earned: it is paid in full, so the free month is owed.
 * given: the free month was applied. closed: it won't happen.
 */
export const REFERRAL_STATES = ['introduced', 'signed', 'earned', 'given', 'closed'] as const;
const referralSchema = new Schema(
  {
    referrer: { type: String, required: true, index: true }, // the account, or local_<id> for a client without one
    via: { type: String, enum: ['link', 'staff'], required: true },
    // The person introduced: whichever of these we know. Only staff ever see them.
    account: String,
    email: { type: String, lowercase: true, trim: true, maxlength: 254 },
    name: { type: String, trim: true, maxlength: 120 },
    inquiryId: String,
    quoteId: String, // the proposal they accepted
    status: { type: String, enum: REFERRAL_STATES, default: 'introduced', index: true },
    signedAt: Date, earnedAt: Date, givenAt: Date, closedAt: Date,
    closedReason: { type: String, trim: true, maxlength: 300 },
    quiet: Boolean, // the person introduced asked us not to share how far things have got (Privacy Policy, sharing)
    byStaff: Boolean, // marked earned, or closed, by hand: the job leaves that decision alone
    askedAt: Date, // when staff were asked which line of a monthly plan is the plan
    noPlan: Boolean, // staff said none of them is: they get a month of Care
    reward: {
      type: new Schema({
        plan: { type: String, required: true }, // "Grow"
        value: { type: Number, required: true }, // what it would have cost, in minor units
        retainerId: String, period: String, invoiceId: String, // on a monthly plan
        seenAt: Date, // they closed the pop-up about it
        from: Date, until: Date, // a month of Care for someone without one
      }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true },
);
// The first person to introduce someone is the one who counts.
for (const k of ['account', 'email', 'inquiryId'] as const) referralSchema.index({ [k]: 1 }, { unique: true, partialFilterExpression: { [k]: { $type: 'string' } } });
referralSchema.index({ 'reward.retainerId': 1, 'reward.period': 1 });
export type ReferralDoc = HydratedDocument<InferSchemaType<typeof referralSchema>>;
export const Referral = model('Referral', referralSchema);
