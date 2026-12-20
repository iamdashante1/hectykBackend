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
    // One entry per WiPay checkout attempt (checkedAt: last server-side lookup, jobs/wipayReconcile.ts). The return handler trusts only these stored values, never the query string.
    wipayOrders: { type: [new Schema({ orderId: { type: String, required: true }, transactionId: { type: String, required: true }, total: { type: Number, required: true }, createdAt: { type: Date, default: Date.now }, checkedAt: Date }, { _id: false })], default: [] },
  },
  { timestamps: true },
);

invoiceSchema.index({ clerkUserId: 1, createdAt: -1 }); // a client's invoices
invoiceSchema.index({ status: 1, dueDate: 1 }); // reminders (jobs/invoiceReminders.ts)
invoiceSchema.index({ 'wipayOrders.orderId': 1 }); // WiPay return lookup
invoiceSchema.index({ status: 1, 'wipayOrders.createdAt': 1 }); // reconciliation (jobs/wipayReconcile.ts)
export const Invoice = model('Invoice', invoiceSchema);

// One row per provider order. The unique providerOrderId makes webhook retries and duplicate events harmless.
const paymentSchema = new Schema(
  {
    invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice', required: true, index: true },
    provider: { type: String, enum: ['wipay', 'manual', 'polar'], default: 'wipay' },
    providerOrderId: { type: String, required: true, unique: true },
    amount: { type: Number, required: true },
    currency: { type: String, required: true },
    // needs_review = money WiPay took that does not belong to a payable invoice (voided, already paid, amount changed). Staff reconcile it.
    status: { type: String, enum: ['paid', 'refunded', 'needs_review'], required: true },
    refundedAmount: Number,
  },
  { timestamps: true },
);

export const Payment = model('Payment', paymentSchema);
