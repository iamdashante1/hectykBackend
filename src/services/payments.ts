import type { HydratedDocument, InferSchemaType } from 'mongoose';
import { Invoice, Payment } from '../models/Invoice.js';
import { day, money, notify } from './notify.js';
import { notifyStaff, pushNotification } from './push.js';
import { logger } from '../lib/logger.js';

type InvoiceDoc = HydratedDocument<InferSchemaType<typeof Invoice.schema>>;
type Order = { orderId: string; transactionId: string; total: number };
const log = (o: Record<string, unknown>) => logger.error({ source: 'wipay', ...o });

/**
 * Records a WiPay payment that has ALREADY been verified (by the signed browser return, or by an authenticated
 * server-side lookup). Idempotent on the transaction id, so the return handler and the reconcile job can both see the
 * same payment and it is recorded once.
 *  - 'paid': this call marked the invoice paid (receipt email, notifications).
 *  - 'duplicate': this transaction was already recorded.
 *  - 'review': genuine money for an invoice that can no longer take it (void, already paid, amount changed): kept as a
 *    needs_review payment for staff to reconcile or refund. Never lost, never applied.
 */
export async function recordVerifiedWipayPayment(invoice: InvoiceDoc, order: Order, via: 'return' | 'reconcile'): Promise<'paid' | 'duplicate' | 'review'> {
  if (await Payment.exists({ providerOrderId: order.transactionId })) return 'duplicate';

  if (invoice.status !== 'issued' || order.total !== invoice.total) {
    const r = await Payment.updateOne(
      { providerOrderId: order.transactionId },
      { $setOnInsert: { invoiceId: invoice._id, provider: 'wipay', providerOrderId: order.transactionId, amount: order.total, currency: invoice.currency, status: 'needs_review' } },
      { upsert: true },
    );
    if (r.upsertedCount) {
      log({ message: 'payment taken for an invoice that is not payable; needs review', via, orderId: order.orderId, transactionId: order.transactionId, invoice: invoice.number, status: invoice.status });
      await notifyStaff({ title: `Card payment needs review: ${invoice.number}`, body: `${invoice.clientName} · ${money(order.total, invoice.currency)}`, url: `/(app)/invoice/${invoice.id}` });
    }
    return r.upsertedCount ? 'review' : 'duplicate';
  }

  const fresh = await Payment.updateOne(
    { providerOrderId: order.transactionId },
    { $setOnInsert: { invoiceId: invoice._id, provider: 'wipay', providerOrderId: order.transactionId, amount: invoice.total, currency: invoice.currency, status: 'paid' } },
    { upsert: true },
  );
  if (!fresh.upsertedCount) return 'duplicate';

  // Only flip an invoice that is still issued (a concurrent void/mark-paid wins; the payment row above stays for review).
  const updated = await Invoice.findOneAndUpdate({ _id: invoice._id, status: 'issued' }, { status: 'paid', paidAt: new Date() }, { returnDocument: 'after' });
  if (!updated) {
    await Payment.updateOne({ providerOrderId: order.transactionId }, { status: 'needs_review' });
    log({ message: 'invoice changed while recording payment; needs review', via, transactionId: order.transactionId, invoice: invoice.number });
    return 'review';
  }
  invoice.status = 'paid'; invoice.paidAt = updated.paidAt;
  await notify({
    to: invoice.clientEmail, template: 'paid',
    data: { paid_amount: money(invoice.total, invoice.currency), currency: invoice.currency, payment_date: day(new Date()), invoice_number: invoice.number },
    dedupeKey: `paid-${order.transactionId}`,
  });
  await pushNotification(invoice.clerkUserId, { title: `Payment received for ${invoice.number}`, url: `/portal/invoices/${invoice.id}` });
  await notifyStaff({ title: `Payment received: ${invoice.number}`, body: `${invoice.clientName} · ${money(invoice.total, invoice.currency)}${via === 'reconcile' ? ' (confirmed with WiPay)' : ''}`, url: `/(app)/invoice/${invoice.id}` });
  return 'paid';
}
