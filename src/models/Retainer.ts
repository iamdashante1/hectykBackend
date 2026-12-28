import { Schema, model } from 'mongoose';

/**
 * Monthly billing for a client (care plans, hosting, monthly add-ons). Each month the retainer-invoices job makes a DRAFT
 * invoice from these lines; staff review and issue it, so nothing reaches a client automatically. Minor units, like invoices.
 * A retainer made from a proposal starts paused: billing begins only when staff switch it on.
 */
export const RETAINER_STATUSES = ['active', 'paused', 'ended'] as const;
const line = new Schema(
  { description: { type: String, required: true, trim: true, maxlength: 300 }, quantity: { type: Number, required: true, min: 1, max: 10_000 }, unitAmount: { type: Number, required: true, min: 0 },
    plan: Boolean }, // the care plan itself, not hosting or an add-on beside it: what a free month covers (services/referrals.ts)
  { _id: false },
);
const retainerSchema = new Schema(
  {
    clientId: { type: String, required: true, index: true }, // Clerk id or local_<id>, like Invoice.clerkUserId
    clientName: { type: String, required: true, trim: true, maxlength: 120 },
    clientEmail: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    projectId: String,
    quoteId: String,
    lines: { type: [line], validate: (v: unknown[]) => v.length > 0 },
    currency: { type: String, default: 'JMD', uppercase: true },
    dayOfMonth: { type: Number, required: true, min: 1, max: 28 }, // 28 at most, so every month has the day
    dueDays: { type: Number, default: 14, min: 1, max: 60 },
    status: { type: String, enum: RETAINER_STATUSES, default: 'paused', index: true },
    nextRunAt: Date, // set only while active
    lastPeriod: String, // "2027-01": the month of the last invoice made
    lastInvoiceId: String,
    endedAt: Date,
  },
  { timestamps: true },
);
retainerSchema.index({ status: 1, nextRunAt: 1 }); // the job's query
retainerSchema.virtual('monthlyTotal').get(function () { return (this.lines ?? []).reduce((s, l) => s + l.quantity * l.unitAmount, 0); });
retainerSchema.set('toJSON', { virtuals: true });

export const Retainer = model('Retainer', retainerSchema);

/** The hour invoices are drafted: 14:00 UTC is 9:00 in Jamaica. */
const RUN_HOUR_UTC = 14;
export const period = (d: Date) => d.toISOString().slice(0, 7);

/**
 * The next run on `day` strictly after `after`, skipping `skipPeriod` (the month already billed), so turning a retainer
 * off and on again, or moving its day, never bills one month twice.
 */
export function nextRun(day: number, after: Date, skipPeriod?: string | null): Date {
  let y = after.getUTCFullYear(), m = after.getUTCMonth();
  for (let i = 0; i < 3; i++) {
    const at = new Date(Date.UTC(y, m, day, RUN_HOUR_UTC));
    if (at > after && period(at) !== skipPeriod) return at;
    m += 1; if (m > 11) { m = 0; y += 1; }
  }
  return new Date(Date.UTC(y, m, day, RUN_HOUR_UTC));
}
