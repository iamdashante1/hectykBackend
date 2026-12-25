import { type HydratedDocument, type InferSchemaType, Schema, model } from 'mongoose';

/** A promo: an amount off every website tier between two dates. Only one runs at a time (services/offers.ts). */
const offerSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    amount: { type: Number, required: true, min: 1 }, // whole JMD
    startsAt: { type: Date, required: true },
    endsAt: { type: Date, required: true }, // the first moment it is over
    holdMonths: { type: Number, default: 2, min: 1, max: 12 }, // how long someone who engages keeps it
    createdBy: String,
  },
  { timestamps: true },
);
offerSchema.index({ endsAt: 1 });
export type OfferDoc = HydratedDocument<InferSchemaType<typeof offerSchema>>;
export const Offer = model('Offer', offerSchema);

/** One person's promo discount, kept for them from the first time they engaged. One per person per promo; ending the promo doesn't touch it, and running it longer only makes it last longer. */
export const HOLD_SOURCES = ['enquiry', 'quote', 'brief', 'meeting', 'onboarding', 'project', 'proposal'] as const;
const holdSchema = new Schema(
  {
    offerId: { type: Schema.Types.ObjectId, ref: 'Offer', required: true },
    name: { type: String, required: true },
    amount: { type: Number, required: true },
    clerkUserId: String, // the account, or local_<id> for a client without one
    email: String, // what they enquired with, or an address their account has proved is theirs
    source: { type: String, enum: HOLD_SOURCES, required: true },
    engagedAt: { type: Date, required: true },
    heldUntil: { type: Date, required: true }, // the last moment of the last day
    quoteId: String, // the accepted proposal it was used on
    usedAt: Date,
  },
  { timestamps: true },
);
holdSchema.index({ offerId: 1, clerkUserId: 1 }, { unique: true, partialFilterExpression: { clerkUserId: { $type: 'string' } } });
holdSchema.index({ offerId: 1, email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } } });
holdSchema.index({ clerkUserId: 1 });
holdSchema.index({ email: 1 });
export type HoldDoc = HydratedDocument<InferSchemaType<typeof holdSchema>>;
export const OfferHold = model('OfferHold', holdSchema);

/** What the website was last rebuilt with (jobs/siteRebuild.ts). One row. */
export const SiteBuild = model('SiteBuild', new Schema({ _id: { type: String, required: true }, print: { type: String, required: true } }, { timestamps: true, versionKey: false }));
