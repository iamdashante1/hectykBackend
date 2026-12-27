import { accountClosures } from './accountClosures.js';
import { feedbackRequests } from './feedbackRequests.js';
import { invoiceReminders } from './invoiceReminders.js';
import { newsletterIssues } from './newsletterIssues.js';
import { legalNotices } from './legalNotices.js';
import { meetingReminders } from './meetingReminders.js';
import { noteReminders } from './noteReminders.js';
import { paymentReceipts } from './paymentReceipts.js';
import { projectRemovals } from './projectRemovals.js';
import { retainerInvoices } from './retainerInvoices.js';
import { siteRebuild } from './siteRebuild.js';
import type { Job } from './runner.js';

export const JOBS: Job[] = [paymentReceipts, invoiceReminders, meetingReminders, noteReminders, retainerInvoices, feedbackRequests, newsletterIssues, accountClosures, projectRemovals, siteRebuild, legalNotices];
export { startJobs, runOnce } from './runner.js';
