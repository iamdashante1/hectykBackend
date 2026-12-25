import { runClosures } from '../services/closure.js';
import type { Job } from './runner.js';

/** Locks accounts whose 30 days are up and clears personal details on day 80 (services/closure.ts). Hourly, so a failure is retried soon. */
export const accountClosures: Job = { name: 'account-closures', everyMs: 60 * 60_000, run: runClosures };
