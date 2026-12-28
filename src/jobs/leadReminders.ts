import { Inquiry } from '../models/Inquiry.js';
import { notifyStaff } from '../services/push.js';
import type { Job } from './runner.js';

/** A lead whose follow-up has come goes to the staff inbox (and staff phones) once. Choosing a new date starts again. */
export const leadReminders: Job = {
  name: 'lead-reminders',
  everyMs: 15 * 60_000,
  async run(now) {
    const due = await Inquiry.find({ followUpAt: { $lte: now }, followedUpAt: { $exists: false }, status: { $nin: ['converted', 'archived'] } }).limit(200);
    for (const q of due) {
      // Claim first, so a repeat run never notifies twice.
      if (!(await Inquiry.updateOne({ _id: q._id, followUpAt: q.followUpAt, followedUpAt: { $exists: false } }, { $set: { followedUpAt: now } })).modifiedCount) continue;
      await notifyStaff({ title: `Follow up with ${q.name}`, body: (q.company || q.message || '').slice(0, 140), url: `/(app)/enquiry/${q.id}` });
    }
    return due.length ? `reminded ${due.length}` : '';
  },
};
