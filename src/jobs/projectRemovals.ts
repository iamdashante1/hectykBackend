import { runRemovals } from '../services/projectRemoval.js';
import type { Job } from './runner.js';

/** Removes projects cancelled 90 days ago and deletes removed ones after 30 more (services/projectRemoval.ts). Hourly, so a failure is retried soon. */
export const projectRemovals: Job = { name: 'project-removals', everyMs: 60 * 60_000, flag: 'project-removals', run: runRemovals };
