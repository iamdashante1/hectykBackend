import { askAdmins, sendAnnouncements } from '../services/legal.js';
import type { Job } from './runner.js';

/** Big changes to the Terms or Privacy Policy: tells the admins one is waiting, and emails clients once an admin approves it. */
export const legalNotices: Job = {
  name: 'legal-notices',
  everyMs: 5 * 60_000,
  async run(now) {
    const asked = await askAdmins(now);
    return [asked ? `asked about ${asked}` : '', await sendAnnouncements(now)].filter(Boolean).join('; ');
  },
};
