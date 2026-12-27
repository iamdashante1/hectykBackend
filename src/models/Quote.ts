import { Schema, model } from 'mongoose';

const lineSchema = new Schema(
  {
    kind: { type: String, enum: ['tier', 'addon', 'custom'], required: true }, // custom = a staff-priced line (e.g. a scoped item)
    id: { type: String, required: true }, name: { type: String, required: true }, unit: { type: String, required: true },
    billing: { type: String, enum: ['one-time', 'monthly'], required: true },
    unitPrice: { type: Number, required: true }, qty: { type: Number, required: true }, lineTotal: { type: Number, required: true },
  },
  { _id: false },
);

// One version of a proposal. Versions are append-only: once a version is sent (`sentAt`) it never changes again; editing a
// sent proposal makes the next version. `items` is what was asked of the catalogue (re-priced on the server); `lines` the result.
const versionSchema = new Schema(
  {
    n: { type: Number, required: true },
    tierId: { type: String, required: true },
    items: { type: [new Schema({ id: String, qty: Number }, { _id: false })], default: [] },
    customLines: { type: [new Schema({ name: String, unitPrice: Number, qty: Number, billing: { type: String, enum: ['one-time', 'monthly'] } }, { _id: false })], default: [] },
    lines: { type: [lineSchema], required: true },
    discount: { type: Number, default: 0 }, // whole JMD off the one-time total
    // The promo behind the discount, if that is what it is (services/offers.ts): shown by name, and used up when this is accepted.
    offer: { type: new Schema({ holdId: String, name: String, until: Date }, { _id: false }), default: undefined },
    oneTimeTotal: { type: Number, required: true },
    monthlyTotal: { type: Number, required: true },
    catalogVersion: { type: Number, required: true },
    upkeep: { type: String, enum: ['hectyk', 'client'] }, // who maintains the finished work, which decides the licence to our materials (Terms 12.7)
    notes: { type: String, trim: true, maxlength: 3000 },
    validUntil: Date,
    createdBy: String,
    sentAt: Date,
  },
  { _id: false, timestamps: { createdAt: true, updatedAt: false } },
);

// Everything priced is copied onto the quote, so later catalogue changes never alter an agreement already issued.
// The top-level tierId/lines/totals mirror the CURRENT version (so lists and the portal read one place); `versions` is the record.
const quoteSchema = new Schema(
  {
    title: { type: String, trim: true, maxlength: 200 }, // e.g. "Coastline Retreats website"; set by staff
    clientId: { type: String, index: true }, // a client chosen by staff (Clerk id or local_<id>); configurator quotes use clerkUserId
    versions: { type: [versionSchema], default: [] },
    currentVersion: Number,
    acceptedVersion: Number,
    acceptance: { name: String, ip: String, userAgent: String, at: Date, by: String, termsVersion: String }, // by: the account, when it was in the portal. termsVersion: missing on ones accepted before the page named the Terms
    viewTokenHash: { type: String, index: { unique: true, sparse: true } },
    viewTokenExpiresAt: Date,
    number: { type: String, required: true, unique: true },
    tierId: { type: String, required: true },
    lines: { type: [lineSchema], required: true },
    oneTimeTotal: { type: Number, required: true },
    monthlyTotal: { type: Number, required: true },
    currency: { type: String, default: 'JMD' },
    catalogVersion: { type: Number, required: true },
    // Configurator output: what was asked for, what the tier already covered, and what still needs scoping.
    estimateKind: { type: String, enum: ['fixed', 'from', 'custom'], default: 'fixed' },
    answers: { type: Schema.Types.Mixed },
    growthModule: String,
    upkeep: { type: String, enum: ['hectyk', 'client'] }, // what they asked for, then the current version's; missing on older ones
    carePlanId: String, // the after-launch plan the client asked about (see catalog.carePlans); not part of any total
    included: { type: [new Schema({ id: String, name: String, qty: Number }, { _id: false })], default: [] },
    needsQuote: { type: [new Schema({ id: String, name: String, qty: Number, reason: String }, { _id: false })], default: [] },
    triggers: { type: [new Schema({ id: String, reason: String }, { _id: false })], default: [] },
    idempotencyKey: { type: String, index: { unique: true, sparse: true } },
    contact: { name: { type: String, required: true, trim: true, maxlength: 120 }, email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 } },
    message: { type: String, trim: true, maxlength: 3000 },
    clerkUserId: { type: String, index: true }, // the account, when the sender was signed in (a team member's is the owner's)
    openedBy: String, // who on the account sent it
    status: { type: String, enum: ['requested', 'proposed', 'accepted', 'declined', 'expired', 'converted'], default: 'requested', index: true },
    invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice' },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
  },
  // A save made from an old copy is refused (409 `changed`). Updates that skip save() must add 1 to __v themselves.
  { timestamps: true, optimisticConcurrency: true },
);

quoteSchema.set('toJSON', { transform: (_d, r: Record<string, unknown>) => { delete r.viewTokenHash; return r; } });
export const Quote = model('Quote', quoteSchema);
export type QuoteDoc = InstanceType<typeof Quote>;
