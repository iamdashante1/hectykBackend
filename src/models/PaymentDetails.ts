import { Schema, model } from 'mongoose';

/** Where clients pay: one account, one row. Admins set it in the app (controllers/paymentDetails.ts); a client sees it only on an invoice they owe. */
const paymentDetailsSchema = new Schema(
  {
    _id: { type: String, default: 'bank' },
    bank: { type: String, required: true, trim: true },
    branch: { type: String, trim: true },
    accountName: { type: String, required: true, trim: true },
    accountNumber: { type: String, required: true, trim: true },
    accountType: { type: String, enum: ['Savings', 'Chequing'], required: true },
    changedBy: { type: String, required: true },
  },
  { timestamps: true, versionKey: false },
);
export const PaymentDetails = model('PaymentDetails', paymentDetailsSchema);
