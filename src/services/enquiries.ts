import { AuditEvent } from '../models/Admin.js';
import { Notification } from '../models/Desk.js';
import { EmailLog } from '../models/EmailLog.js';
import { Inquiry } from '../models/Inquiry.js';

/** What was done stays in the activity log. Who it was about doesn't. */
export const unname = (entity: string, ids: string[]) => AuditEvent.updateMany({ entity, entityId: { $in: ids } }, { $set: { summary: 'Details removed' } });

/** What else says who wrote: the team's notifications, the emails about it, and the activity log. */
const traces = (ids: string[]) => Promise.all([
  Notification.deleteMany({ url: { $in: ids.map((id) => `/(app)/enquiry/${id}`) } }),
  EmailLog.deleteMany({ dedupeKey: { $in: ids.flatMap((id) => [`inquiry-internal-${id}`, `inquiry-ack-${id}`]) } }),
  unname('inquiry', ids),
]);

/** Deletes enquiries. The traces go first: a run that stops half way finds the enquiries again. */
export async function deleteEnquiries(ids: string[]) {
  if (!ids.length) return;
  await traces(ids);
  await Inquiry.deleteMany({ _id: { $in: ids } });
}

/** Someone's account was deleted: enquiries that led nowhere go, and the rest stay in the reports without the person. */
export async function forgetEnquiries(accounts: string[], emails: string[]) {
  const theirs = await Inquiry.find({ $or: [{ clerkUserId: { $in: accounts } }, { email: { $in: emails } }] }).select('status').lean();
  const kept = theirs.filter((q) => q.status === 'converted').map((q) => String(q._id));
  await deleteEnquiries(theirs.filter((q) => q.status !== 'converted').map((q) => String(q._id)));
  if (!kept.length) return;
  await traces(kept);
  await Inquiry.updateMany({ _id: { $in: kept } }, { $set: { name: 'Account deleted', notes: [] }, $unset: { email: 1, phone: 1, company: 1, message: 1, clerkUserId: 1 } });
}
