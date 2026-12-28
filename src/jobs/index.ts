import { accountClosures } from './accountClosures.js';
import { feedbackRequests } from './feedbackRequests.js';
import { invoiceReminders } from './invoiceReminders.js';
import { newsletterIssues } from './newsletterIssues.js';
import { leadCleanup } from './leadCleanup.js';
import { leadReminders } from './leadReminders.js';
import { legalNotices } from './legalNotices.js';
import { meetingReminders } from './meetingReminders.js';
import { noteReminders } from './noteReminders.js';
import { paymentReceipts } from './paymentReceipts.js';
import { projectRemovals } from './projectRemovals.js';
import { referralRewards } from './referralRewards.js';
import { retainerInvoices } from './retainerInvoices.js';
import { siteRebuild } from './siteRebuild.js';
import type { Job } from './runner.js';

export const JOBS: Job[] = [paymentReceipts, invoiceReminders, meetingReminders, noteReminders, leadReminders, referralRewards, retainerInvoices, feedbackRequests, newsletterIssues, accountClosures, projectRemovals, siteRebuild, legalNotices, leadCleanup];
export { startJobs, runOnce } from './runner.js';
