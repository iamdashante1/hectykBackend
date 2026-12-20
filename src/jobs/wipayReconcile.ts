import { Invoice, Payment } from '../models/Invoice.js';
import { recordVerifiedWipayPayment } from '../services/payments.js';
import { retrieveTransaction, toWipayTotal, wapiConfigured } from '../services/wipay.js';
import type { Job } from './runner.js';

const MIN = 60_000;
/** How long to wait before asking WiPay about the same checkout again: often at first, then rarely. */
const recheckAfter = (ageMs: number) => (ageMs < 2 * 60 * MIN ? 15 * MIN : 2 * 60 * MIN);

/**
 * Closes the "paid, then closed the tab" gap: for card checkouts opened 15 minutes to 3 days ago with no payment
 * recorded, ask WiPay (authenticated WAPI lookup) whether the transaction succeeded. Marks paid only when WiPay says
 * success AND transaction id, order id, total and currency all match what we asked it to charge. Anything else
 * changes nothing; a lookup error just waits for the next run. Paid and void invoices are included so a second
 * successful checkout (a double charge) is recorded as "needs review" instead of going unnoticed.
 */
export const wipayReconcile: Job = {
  name: 'wipay-reconcile',
  everyMs: 15 * MIN,
  disabled: () => (wapiConfigured ? null : 'WIPAY_WAPI_KEY not set: payments are confirmed only by the customer returning from WiPay'),
  async run(now) {
    const t = now.getTime();
    const invoices = await Invoice.find({ status: { $in: ['issued', 'paid', 'void'] }, wipayOrders: { $elemMatch: { createdAt: { $lte: new Date(t - 15 * MIN), $gte: new Date(t - 3 * 24 * 60 * MIN) } } } }).limit(100);
    let checked = 0, paid = 0, review = 0;
    for (const inv of invoices) {
      for (const order of inv.wipayOrders) {
        const age = t - new Date(order.createdAt ?? 0).getTime();
        if (age < 15 * MIN || age > 3 * 24 * 60 * MIN) continue;
        if (order.checkedAt && t - new Date(order.checkedAt).getTime() < recheckAfter(age)) continue;
        if (await Payment.exists({ providerOrderId: order.transactionId })) continue;
        checked++;
        const tx = await retrieveTransaction(order.transactionId);
        await Invoice.updateOne({ _id: inv._id, 'wipayOrders.orderId': order.orderId }, { $set: { 'wipayOrders.$.checkedAt': now } });
        const matches = tx && tx.status === 'success' && tx.transactionId === order.transactionId && tx.orderId === order.orderId
          && Number(tx.total) === Number(toWipayTotal(order.total)) && tx.currency.toUpperCase() === inv.currency;
        if (!matches) continue;
        const outcome = await recordVerifiedWipayPayment(inv, order, 'reconcile');
        if (outcome === 'paid') paid++;
        if (outcome === 'review') review++;
      }
    }
    return checked ? `looked up ${checked}; ${paid} paid, ${review} for review` : '';
  },
};
