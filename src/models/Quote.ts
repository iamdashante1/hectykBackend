import { Schema, model } from 'mongoose';

const lineSchema = new Schema(
  {
    kind: { type: String, enum: ['tier', 'addon'], required: true },
    id: { type: String, required: true }, name: { type: String, required: true }, unit: { type: String, required: true },
    billing: { type: String, enum: ['one-time', 'monthly'], required: true },
    unitPrice: { type: Number, required: true }, qty: { type: Number, required: true }, lineTotal: { type: Number, required: true },
  },
  { _id: false },
);

// Everything priced is copied onto the quote, so later catalogue changes never alter an agreement already issued.
const quoteSchema = new Schema(
  {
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
    carePlanId: String, // the after-launch plan the client asked about (see catalog.carePlans); not part of any total
    included: { type: [new Schema({ id: String, name: String, qty: Number }, { _id: false })], default: [] },
    needsQuote: { type: [new Schema({ id: String, name: String, qty: Number, reason: String }, { _id: false })], default: [] },
    triggers: { type: [new Schema({ id: String, reason: String }, { _id: false })], default: [] },
    idempotencyKey: { type: String, index: { unique: true, sparse: true } },
    contact: { name: { type: String, required: true, trim: true, maxlength: 120 }, email: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 } },
    message: { type: String, trim: true, maxlength: 3000 },
    clerkUserId: { type: String, index: true }, // set only when the sender was signed in
    status: { type: String, enum: ['requested', 'proposed', 'accepted', 'declined', 'expired', 'converted'], default: 'requested', index: true },
    invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice' },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
  },
  { timestamps: true },
);

export const Quote = model('Quote', quoteSchema);
