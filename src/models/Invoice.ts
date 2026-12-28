import { Schema, model } from 'mongoose';

const lineItem = new Schema(
  { description: { type: String, required: true, trim: true, maxlength: 300 }, quantity: { type: Number, required: true, min: 1, max: 10_000 }, unitAmount: { type: Number, required: true, min: 0 } },
  { _id: false },
);

// Money is stored in minor units (cents) as integers. `total` is always computed on the server from lineItems.
const invoiceSchema = new Schema(
  {
    number: { type: String, required: true, unique: true },
    clerkUserId: { type: String, required: true, index: true }, // the client who owns it
    clientName: { type: String, required: true, trim: true },
    clientEmail: { type: String, required: true, trim: true, lowercase: true },
    currency: { type: String, required: true, uppercase: true, minlength: 3, maxlength: 3 },
    lineItems: { type: [lineItem], validate: (v: unknown[]) => v.length > 0 },
    total: { type: Number, required: true, min: 0 },
    status: { type: String, enum: ['draft', 'issued', 'paid', 'refunded', 'void'], default: 'draft', index: true },
    issuedAt: Date,
    dueDate: Date,
    paidAt: Date,
    receiptDue: Date, // until then "paid" can be undone; then the client gets their receipt (services/payments.ts)
    refundedAt: Date,
    // One of the payments a proposal is billed in (catalog/index.ts, paymentStages). Drafted when it becomes a project.
    quoteId: { type: Schema.Types.ObjectId, ref: 'Quote' },
    stage: String,
    // Drafted by the retainer job (models/Retainer.ts): which retainer and month. One invoice per retainer per month.
    retainerId: String,
    period: String,
    referralId: String, // carries a free month for introducing someone (services/referrals.ts)
  },
  // A save made from an old copy is refused (409 `changed`). Updates that skip save() must add 1 to __v themselves.
  { timestamps: true, optimisticConcurrency: true },
);

invoiceSchema.index({ quoteId: 1 }, { sparse: true });
invoiceSchema.index({ clerkUserId: 1, createdAt: -1 }); // a client's invoices
invoiceSchema.index({ retainerId: 1, period: 1 }, { unique: true, partialFilterExpression: { retainerId: { $type: 'string' } } });
invoiceSchema.index({ receiptDue: 1 }, { sparse: true }); // jobs/paymentReceipts.ts
invoiceSchema.index({ status: 1, dueDate: 1 }); // reminders (jobs/invoiceReminders.ts)
export const Invoice = model('Invoice', invoiceSchema);

// One row per recorded payment (all payments are bank transfers, recorded by an admin). The unique providerOrderId makes a
// repeated "mark paid" harmless.
const paymentSchema = new Schema(
  {
    invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice', required: true, index: true },
    provider: { type: String, enum: ['manual'], default: 'manual' },
    providerOrderId: { type: String, required: true, unique: true },
    amount: { type: Number, required: true },
    currency: { type: String, required: true },
    status: { type: String, enum: ['paid', 'refunded'], required: true },
    refundedAmount: Number,
  },
  { timestamps: true },
);

export const Payment = model('Payment', paymentSchema);
