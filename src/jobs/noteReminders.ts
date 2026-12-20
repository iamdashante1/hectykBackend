import { ClientNote } from '../models/Admin.js';
import { notifyStaff } from '../services/push.js';
import type { Job } from './runner.js';

/** A client-note reminder whose time has come goes to the staff inbox (and staff phones) once. */
export const noteReminders: Job = {
  name: 'note-reminders',
  everyMs: 15 * 60_000,
  async run(now) {
    const due = await ClientNote.find({ remindAt: { $lte: now }, doneAt: { $exists: false }, remindedAt: { $exists: false } }).limit(200);
    for (const n of due) {
      // Claim first, so a repeat run (or a crash after sending) never notifies twice.
      const claimed = await ClientNote.updateOne({ _id: n._id, remindedAt: { $exists: false } }, { $set: { remindedAt: now } });
      if (!claimed.modifiedCount) continue;
      await notifyStaff({ title: 'Reminder', body: n.body.slice(0, 200), url: `/(app)/client/${n.clientId}` });
    }
    return due.length ? `reminded ${due.length}` : '';
  },
};
