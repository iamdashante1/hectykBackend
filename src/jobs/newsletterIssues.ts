import { newsletterEmailReady, sendDueIssues } from '../services/newsletter.js';
import type { Job } from './runner.js';

/** Sends newsletter issues at their scheduled time, and finishes a send that a restart interrupted. */
export const newsletterIssues: Job = {
  name: 'newsletter-issues',
  everyMs: 60_000,
  disabled: () => (newsletterEmailReady() ? null : 'email or API_PUBLIC_URL is not set up'),
  run: (now) => sendDueIssues(now),
};
