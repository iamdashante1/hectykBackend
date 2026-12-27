import { Meeting } from '../models/Desk.js';
import { meetingData } from '../services/meetings.js';
import { notify } from '../services/notify.js';
import { askedBy, emailTeam } from '../services/teamNotify.js';
import type { Job } from './runner.js';

const HOUR = 36e5;

/**
 * The `meeting-reminder` email says "Tomorrow", so it goes only to confirmed meetings starting 20-26 hours from now,
 * and not to one confirmed in the last hour (the confirmation email is still fresh). Once per meeting time.
 */
export const meetingReminders: Job = {
  name: 'meeting-reminders',
  flag: 'meeting-reminders',
  everyMs: 15 * 60_000,
  async run(now) {
    const t = now.getTime();
    const due = await Meeting.find({ status: 'confirmed', startsAt: { $gte: new Date(t + 20 * HOUR), $lte: new Date(t + 26 * HOUR) }, updatedAt: { $lte: new Date(t - HOUR) } }).limit(500);
    let sent = 0;
    for (const m of due) {
      const mail = { template: 'meeting-reminder', dedupeKey: `meeting-reminder-${m.id}-${m.startsAt!.getTime()}`, data: meetingData(m) };
      const { email } = await askedBy(m.clerkUserId, m);
      const r = email ? await notify({ to: email, recipientId: m.clerkUserId, ...mail }) : null;
      // Everyone who got the confirmation.
      await emailTeam({ ownerId: m.clerkUserId, ...mail, alreadySent: [email], includeOwner: true });
      if (r?.status === 'accepted') sent++;
    }
    return due.length ? `checked ${due.length}; sent ${sent}` : '';
  },
};
