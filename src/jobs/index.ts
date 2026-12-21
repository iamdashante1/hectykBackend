import { invoiceReminders } from './invoiceReminders.js';
import { meetingReminders } from './meetingReminders.js';
import { noteReminders } from './noteReminders.js';
import type { Job } from './runner.js';

export const JOBS: Job[] = [invoiceReminders, meetingReminders, noteReminders];
export { startJobs, runOnce } from './runner.js';
