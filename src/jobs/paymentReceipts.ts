import { Invoice } from '../models/Invoice.js';
import { sendReceipt } from '../services/payments.js';
import type { Job } from './runner.js';

/** Receipts that waited until a payment could no longer be undone (services/payments.ts). Not behind a switch: a receipt is owed. */
export const paymentReceipts: Job = {
  name: 'payment-receipts',
  everyMs: 30_000,
  async run(now) {
    const due = await Invoice.find({ status: 'paid', receiptDue: { $lte: now } }).limit(200);
    for (const inv of due) await sendReceipt(inv);
    return due.length ? `sent ${due.length}` : '';
  },
};
