import { Invoice } from '../models/Invoice.js';
import { Referral } from '../models/Referral.js';
import { advance, giveBack, giveCare } from '../services/referrals.js';
import type { Job } from './runner.js';

const DAY = 864e5;

/**
 * Follows each introduction from the new client's proposal to their last payment, then gives the free month to a client without a monthly
 * plan. For one with a plan, jobs/retainerInvoices.ts puts it on the next invoice. Not behind the Referrals switch: what is under way is owed.
 */
export const referralRewards: Job = {
  name: 'referral-rewards',
  everyMs: 60 * 60_000,
  async run(now) {
    let moved = 0, given = 0;
    // A closed one can come back: a declined proposal is sometimes followed by one they accept.
    for await (const r of Referral.find({ status: { $ne: 'given' }, byStaff: { $ne: true } }).cursor()) if ((await advance(r, now)) !== r.status) moved++;
    // Taken for an invoice that was never made (the plan was switched off at that moment): they're still owed it.
    for (const r of await Referral.find({ status: 'given', 'reward.retainerId': { $exists: true }, 'reward.invoiceId': { $exists: false }, givenAt: { $lt: new Date(now.getTime() - DAY) } })) {
      const on = await Invoice.findOne({ referralId: r.id, status: { $ne: 'void' } }).select('_id').lean();
      if (on) await Referral.updateOne({ _id: r._id }, { $set: { 'reward.invoiceId': String(on._id) } });
      else await giveBack(r.id);
    }
    for (const referrer of await Referral.distinct('referrer', { status: 'earned' })) if (await giveCare(referrer, now)) given++;
    return [moved && `moved ${moved}`, given && `gave ${given}`].filter(Boolean).join(', ');
  },
};
