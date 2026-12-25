import { randomUUID } from 'node:crypto';
import { logger } from '../lib/logger.js';
import { JobLock } from '../models/JobLock.js';
import { flagOn, type FlagKey } from '../services/flags.js';
import { reportProblem } from '../services/problems.js';

export interface Job {
  name: string;
  /** Minimum time between runs, across every instance. */
  everyMs: number;
  /** Skipped (and logged once at start) when this returns a reason. */
  disabled?: () => string | null;
  /** Rests while this server flag is off. Checked before every run, so switching it needs no restart. */
  flag?: FlagKey;
  /** Must be idempotent: a run can repeat after a crash. Returns a short summary for the log. */
  run: (now: Date) => Promise<string>;
}

const log = (level: 'info' | 'error', o: Record<string, unknown>) => logger[level]({ source: 'jobs', ...o });
const LEASE_MS = 10 * 60_000; // longer than any job should take; an expired lease means the runner died

/**
 * Takes the job's lease if it is due and free. Atomic: a filter on (due AND unlocked) plus the unique _id means two
 * instances racing for the same job can't both win.
 */
export async function acquire(name: string, owner: string, now = new Date()): Promise<boolean> {
  try {
    const got = await JobLock.findOneAndUpdate(
      { _id: name, nextRunAt: { $lte: now }, lockedUntil: { $lte: now } },
      { $set: { lockedUntil: new Date(now.getTime() + LEASE_MS), owner } },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
    return got?.owner === owner;
  } catch (e) {
    if ((e as { code?: number }).code === 11000) return false; // the row exists and isn't due/free: someone else has it
    throw e;
  }
}

export async function release(name: string, owner: string, everyMs: number, outcome: { result?: string; error?: string }, now = new Date()) {
  await JobLock.updateOne(
    { _id: name, owner },
    { $set: { lockedUntil: now, nextRunAt: new Date(now.getTime() + everyMs), lastRunAt: now, lastResult: outcome.result ?? null, lastError: outcome.error ?? null } },
  );
}

/** Runs one job now if this instance can take its lease. Returns the summary, or null when it wasn't this instance's turn. */
export async function runOnce(job: Job, owner: string, now = new Date()): Promise<string | null> {
  if (job.flag && !(await flagOn(job.flag))) return null;
  if (!(await acquire(job.name, owner, now))) return null;
  try {
    const result = await job.run(now);
    await release(job.name, owner, job.everyMs, { result });
    if (result) log('info', { job: job.name, result });
    return result;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await release(job.name, owner, job.everyMs, { error }).catch(() => {});
    log('error', { job: job.name, error });
    await reportProblem('Automatic job', job.name);
    return null;
  }
}

/** Starts the scheduler: every `tickMs` it offers each enabled job a turn. Returns a stop function for graceful shutdown. */
export function startJobs(jobs: Job[], tickMs = 60_000): () => Promise<void> {
  const owner = randomUUID();
  const enabled = jobs.filter((j) => {
    const why = j.disabled?.();
    if (why) log('info', { job: j.name, disabled: why });
    return !why;
  });
  let running: Promise<unknown> = Promise.resolve();
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    running = (async () => { for (const j of enabled) if (!stopped) await runOnce(j, owner); })().catch((e) => log('error', { error: String(e) }));
  };
  const timer = setInterval(tick, tickMs);
  timer.unref();
  setTimeout(tick, 5_000).unref(); // first pass shortly after boot, once the database is warm
  log('info', { msg: 'jobs started', jobs: enabled.map((j) => j.name) });
  return async () => { stopped = true; clearInterval(timer); await running; };
}
