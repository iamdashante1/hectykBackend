import { accountClosures } from './accountClosures.js';
import { feedbackRequests } from './feedbackRequests.js';
import { invoiceReminders } from './invoiceReminders.js';
import { newsletterIssues } from './newsletterIssues.js';
import { meetingReminders } from './meetingReminders.js';
import { noteReminders } from './noteReminders.js';
import { retainerInvoices } from './retainerInvoices.js';
import type { Job } from './runner.js';

export const JOBS: Job[] = [invoiceReminders, meetingReminders, noteReminders, retainerInvoices, feedbackRequests, newsletterIssues, accountClosures];
export { startJobs, runOnce } from './runner.js';
