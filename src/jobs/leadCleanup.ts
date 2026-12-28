import { Inquiry } from '../models/Inquiry.js';
import { Referral } from '../models/Referral.js';
import { Project } from '../models/Work.js';
import type { Job } from './runner.js';

/** Privacy Policy, Retention: "Enquiries that do not lead to a project: up to 12 months, then deleted." */
export const leadCleanup: Job = {
  name: 'lead-cleanup',
  everyMs: 24 * 60 * 60_000,
  async run(now) {
    const before = new Date(now); before.setUTCFullYear(before.getUTCFullYear() - 1);
    let gone = 0;
    for (const q of await Inquiry.find({ createdAt: { $lt: before }, status: { $ne: 'converted' } }).select('clerkUserId').limit(500).lean()) {
      // Signed in when they wrote, and a client since: part of their records.
      if (q.clerkUserId && (await Project.exists({ clerkUserId: q.clerkUserId }))) continue;
      await Inquiry.deleteOne({ _id: q._id });
      await Referral.deleteOne({ inquiryId: String(q._id), status: { $in: ['introduced', 'closed'] } });
      gone++;
    }
    return gone ? `deleted ${gone}` : '';
  },
};
