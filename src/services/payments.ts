import type { HydratedDocument, InferSchemaType } from 'mongoose';
import { Invoice, Payment } from '../models/Invoice.js';
import { day, money, notify } from './notify.js';
import { pushNotification } from './push.js';
import { emailTeam, pushToTeam } from './teamNotify.js';

/** Recording that a client paid. For ten minutes it can be undone (a tap on the wrong invoice), so the receipt waits until then. */
export type InvoiceDoc = HydratedDocument<InferSchemaType<typeof Invoice.schema>>;
export const UNDO_MINUTES = 10;

/** The payment that goes with a paid invoice. One per invoice, however often this runs. */
export const keepPayment = (inv: InvoiceDoc) => Payment.updateOne(
  { providerOrderId: `manual-${inv.id}` },
  { $setOnInsert: { invoiceId: inv._id, provider: 'manual', providerOrderId: `manual-${inv.id}`, amount: inv.total, currency: inv.currency, status: 'paid' } },
  { upsert: true },
);

/** Paid so recently that it can still be undone. Goes by `paidAt`, so it ends exactly when the receipt may go. */
export const undoableSince = () => new Date(Date.now() - UNDO_MINUTES * 60_000);

/**
 * The client's receipt and notice, once. Whoever moves `receiptDue` on has two minutes to send it; if they stop half way it is
 * due again, and the emails that did go aren't repeated (notify's dedupe keys).
 */
export async function sendReceipt(was: InvoiceDoc) {
  const inv = await Invoice.findOneAndUpdate({ _id: was._id, status: 'paid', receiptDue: was.receiptDue }, { $set: { receiptDue: new Date(Date.now() + 2 * 60_000) }, $inc: { __v: 1 } }, { returnDocument: 'after' });
  if (!inv) return;
  const data = { paid_amount: money(inv.total, inv.currency), currency: inv.currency, payment_date: day(inv.paidAt ?? new Date()), invoice_number: inv.number };
  const dedupeKey = `paid-manual-${inv.id}`;
  await notify({ to: inv.clientEmail, template: 'paid', data, dedupeKey });
  await emailTeam({ ownerId: inv.clerkUserId, template: 'paid', data, dedupeKey, billing: true, alreadySent: [inv.clientEmail] });
  const note = { title: `Payment received for ${inv.number}`, url: `/portal/invoices/${inv.id}` };
  await pushNotification(inv.clerkUserId, note);
  await pushToTeam(inv.clerkUserId, note, undefined, { billing: true });
  await Invoice.updateOne({ _id: inv._id }, { $unset: { receiptDue: 1 }, $inc: { __v: 1 } });
}
