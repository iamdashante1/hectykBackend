import { formatRef, nextSeq } from '../models/Counter.js';
import { Invoice } from '../models/Invoice.js';
import { Retainer, nextRun, period } from '../models/Retainer.js';
import { notifyStaff } from '../services/push.js';
import { Referral } from '../models/Referral.js';
import { takeFreeMonth, tellReward } from '../services/referrals.js';
import type { Job } from './runner.js';

/**
 * Drafts each active retainer's invoice when its day comes. Drafts only: staff review and issue them, so no client is
 * emailed by this job. Idempotent: one invoice per retainer per month (unique index on retainerId+period, and a check
 * first), and the retainer moves on to next month only after its invoice exists. A month missed while the server was down
 * is drafted on the next runs, one month per run, never skipped. A free month for introducing someone (services/referrals.ts) makes the plan's
 * line J$0. When that leaves nothing to pay, the invoice is settled already: nobody is asked for money or sent a receipt.
 */
export const retainerInvoices: Job = {
  name: 'retainer-invoices',
  everyMs: 60 * 60_000,
  async run(now) {
    const due = await Retainer.find({ status: 'active', nextRunAt: { $lte: now } }).limit(200);
    let made = 0;
    for (const r of due) {
      const runAt = r.nextRunAt!;
      const month = period(runAt);
      let inv = await Invoice.findOne({ retainerId: r.id, period: month });
      if (!inv) {
        const free = await takeFreeMonth({ id: r.id, clientId: r.clientId, lines: r.lines }, month, now);
        const lineItems = r.lines.map((l, i) => (i === free?.line
          ? { description: `${l.description} (${monthName(runAt)}): free month, thank you for your referral`, quantity: l.quantity, unitAmount: 0 }
          : { description: `${l.description} (${monthName(runAt)})`, quantity: l.quantity, unitAmount: l.unitAmount }));
        const total = lineItems.reduce((s, l) => s + l.quantity * l.unitAmount, 0);
        try {
          inv = await Invoice.create({
            number: formatRef('HX', await nextSeq('invoice')), clerkUserId: r.clientId, clientName: r.clientName, clientEmail: r.clientEmail,
            currency: r.currency, lineItems, total, ...(free && !total ? { status: 'paid', issuedAt: now, paidAt: now } : { status: 'draft' }), ...(free ? { referralId: free.referral.id } : {}),
            dueDate: new Date(runAt.getTime() + r.dueDays * 864e5), retainerId: r.id, period: month,
          });
          if (total || !free) made += 1;
        } catch (e) {
          if ((e as { code?: number }).code !== 11000) throw e;
          inv = await Invoice.findOne({ retainerId: r.id, period: month }); // another run made it a moment ago
        }
      }
      if (inv?.referralId) {
        const told = await Referral.findOneAndUpdate({ _id: inv.referralId, 'reward.invoiceId': { $exists: false }, reward: { $exists: true } }, { $set: { 'reward.invoiceId': inv.id } }, { returnDocument: 'after' });
        if (told) await tellReward(told);
      }
      // Advance only from the month just billed, and only if nobody changed the retainer meanwhile.
      await Retainer.updateOne({ _id: r._id, status: 'active', nextRunAt: runAt }, { $set: { nextRunAt: nextRun(r.dayOfMonth, runAt, month), lastPeriod: month, lastInvoiceId: inv?.id } });
    }
    if (made) await notifyStaff({ title: made === 1 ? 'A retainer invoice is ready' : `${made} retainer invoices are ready`, body: 'Drafted for this month. Review and issue them in Finance.', url: '/(app)/retainers' });
    return made ? `drafted ${made}` : '';
  },
};

const monthName = (d: Date) => new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
