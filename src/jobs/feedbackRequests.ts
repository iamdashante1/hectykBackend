import { env } from '../config/env.js';
import { Handover } from '../models/Handover.js';
import { Project } from '../models/Work.js';
import { contactEmail, contactFirstName } from '../services/clients.js';
import { notify } from '../services/notify.js';
import type { Job } from './runner.js';

const DAY = 864e5;

/**
 * Asks for feedback once, two weeks after the launch date on a project's handover. Only launches from the last 30 days, so
 * switching it on doesn't write to everyone from years back. Off until FEEDBACK_URL says where the form is.
 */
export const feedbackRequests: Job = {
  name: 'feedback-requests',
  everyMs: 6 * 60 * 60_000,
  disabled: () => (env.FEEDBACK_URL ? null : 'FEEDBACK_URL is not set'),
  async run(now) {
    const t = now.getTime();
    const due = await Handover.find({ launchedAt: { $lte: new Date(t - 14 * DAY), $gte: new Date(t - 30 * DAY) }, liveUrl: { $exists: true } }).limit(200).lean();
    let sent = 0;
    for (const h of due) {
      const p = await Project.findById(h.projectId).select('status addedFinished').lean();
      if (p?.status !== 'launched' || p.addedFinished) continue;
      const [to, name] = await Promise.all([contactEmail(h.clerkUserId), contactFirstName(h.clerkUserId)]);
      if (!to || !name) continue;
      const r = await notify({ to, recipientId: h.clerkUserId, template: 'feedback', dedupeKey: `feedback-${h.projectId}`, data: { client_name: name, feedback_url: env.FEEDBACK_URL! } });
      if (r.status === 'accepted') sent++;
    }
    return sent ? `asked ${sent}` : '';
  },
};
