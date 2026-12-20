import { invoiceReminders } from './invoiceReminders.js';
import { meetingReminders } from './meetingReminders.js';
import { noteReminders } from './noteReminders.js';
import type { Job } from './runner.js';
import { wipayReconcile } from './wipayReconcile.js';

export const JOBS: Job[] = [wipayReconcile, invoiceReminders, meetingReminders, noteReminders];
export { startJobs, runOnce } from './runner.js';
