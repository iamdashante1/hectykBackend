import { catalog } from '../catalog/index.js';
import { Inquiry } from '../models/Inquiry.js';
import { Referral } from '../models/Referral.js';
import { Project } from '../models/Work.js';
import { deleteEnquiries, unname } from '../services/enquiries.js';
import type { Job } from './runner.js';

const back = (now: Date, months: number) => { const d = new Date(now); d.setUTCMonth(d.getUTCMonth() - months); return d; };
/**
 * Privacy Policy, Retention. Enquiries that do not lead to a project: up to 12 months, then deleted, with the notifications and emails about them.
 * Introductions: up to 12 months without a signed proposal (Terms, section 3, says the same), otherwise up to 2 years after they ended.
 */
export const leadCleanup: Job = {
  name: 'lead-cleanup',
  everyMs: 24 * 60 * 60_000,
  async run(now) {
    const gone: string[] = [];
    for (const q of await Inquiry.find({ createdAt: { $lt: back(now, 12) }, status: { $ne: 'converted' } }).select('clerkUserId').limit(500).lean()) {
      // Signed in when they wrote, and a client since: part of their records.
      if (q.clerkUserId && (await Project.exists({ clerkUserId: q.clerkUserId }))) continue;
      gone.push(String(q._id));
    }
    await deleteEnquiries(gone);
    const over = (await Referral.find({ $or: [{ status: 'introduced', createdAt: { $lt: back(now, catalog.referrals.months) } }, { status: 'closed', closedAt: { $lt: back(now, 24) } }] }).select('_id').lean()).map((r) => String(r._id));
    // A free month that was given stays in the accounts, without the person who was introduced.
    const kept = (await Referral.find({ status: 'given', givenAt: { $lt: back(now, 24) }, $or: ['account', 'email', 'name', 'inquiryId'].map((k) => ({ [k]: { $exists: true } })) }).select('_id').lean()).map((r) => String(r._id));
    if (over.length + kept.length) await unname('referral', [...over, ...kept]);
    if (over.length) await Referral.deleteMany({ _id: { $in: over } });
    if (kept.length) await Referral.updateMany({ _id: { $in: kept } }, { $unset: { account: 1, email: 1, name: 1, inquiryId: 1 } });
    const n = gone.length + over.length + kept.length;
    return n ? `enquiries ${gone.length}, introductions ${over.length + kept.length}` : '';
  },
};
