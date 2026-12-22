import { formatRef, nextSeq } from '../models/Counter.js';
import { Invoice } from '../models/Invoice.js';
import { Retainer, nextRun, period } from '../models/Retainer.js';
import { notifyStaff } from '../services/push.js';
import type { Job } from './runner.js';

/**
 * Drafts each active retainer's invoice when its day comes. Drafts only: staff review and issue them, so no client is
 * emailed by this job. Idempotent: one invoice per retainer per month (unique index on retainerId+period, and a check
 * first), and the retainer moves on to next month only after its invoice exists. A month missed while the server was down
 * is drafted on the next runs, one month per run, never skipped.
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
        try {
          inv = await Invoice.create({
            number: formatRef('HX', await nextSeq('invoice')), clerkUserId: r.clientId, clientName: r.clientName, clientEmail: r.clientEmail,
            currency: r.currency, lineItems: r.lines.map((l) => ({ description: `${l.description} (${monthName(runAt)})`, quantity: l.quantity, unitAmount: l.unitAmount })),
            total: r.lines.reduce((s, l) => s + l.quantity * l.unitAmount, 0), status: 'draft',
            dueDate: new Date(runAt.getTime() + r.dueDays * 864e5), retainerId: r.id, period: month,
          });
          made += 1;
        } catch (e) {
          if ((e as { code?: number }).code !== 11000) throw e;
          inv = await Invoice.findOne({ retainerId: r.id, period: month }); // another run made it a moment ago
        }
      }
      // Advance only from the month just billed, and only if nobody changed the retainer meanwhile.
      await Retainer.updateOne({ _id: r._id, status: 'active', nextRunAt: runAt }, { $set: { nextRunAt: nextRun(r.dayOfMonth, runAt, month), lastPeriod: month, lastInvoiceId: inv?.id } });
    }
    if (made) await notifyStaff({ title: made === 1 ? 'A retainer invoice is ready' : `${made} retainer invoices are ready`, body: 'Drafted for this month. Review and issue them in Finance.', url: '/(app)/retainers' });
    return made ? `drafted ${made}` : '';
  },
};

const monthName = (d: Date) => new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
