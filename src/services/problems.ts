import mongoose from 'mongoose';
import { logger } from '../lib/logger.js';
import { Problem } from '../models/Problem.js';
import { flagOn } from './flags.js';
import { notifyStaff } from './push.js';

/**
 * Tells staff when something breaks: a page crashed on the website, the API failed, or an automatic job didn't finish.
 * The same problem alerts once, then at most every 6 hours with how often it happened. All problems together are limited per
 * hour, because anyone can post to the crash address. The full error is in the server log; an alert never carries its message,
 * which could hold a client's details or a stranger's words. It can't report that the whole API is down.
 */
const REPEAT_MS = 6 * 3_600_000;
export const HOURLY_LIMIT = 5;

const KIND = /^[A-Z][A-Za-z]{2,40}$/;
/** The kind of error ("TypeError"), or a plain word when it isn't one we recognise. */
export const errorKind = (name: unknown) => (typeof name === 'string' && KIND.test(name) ? name : 'Error');
/** A path without what identifies someone: ids, codes and link tokens become ":id". */
export const safePath = (path: string) => {
  const clean = path.split(/[?#]/)[0]!.split('/').filter(Boolean).slice(0, 6).map((s) => (/^[a-z][a-z-]{0,30}$/.test(s) ? s : ':id')).join('/');
  return `/${clean}`;
};

type Where = 'Website' | 'API' | 'Automatic job';
const TITLE: Record<Where, string> = { Website: 'A page crashed on the website', API: 'The API had an error', 'Automatic job': 'An automatic job failed' };

/** `what` is one we wrote or cleaned with the helpers above, never raw text. Never throws, and nothing should wait for it. */
export async function reportProblem(where: Where, what: string, now = new Date()): Promise<void> {
  try {
    if (mongoose.connection.readyState !== 1 || !(await flagOn('problem-alerts'))) return;
    const _id = `${where}|${what}`.slice(0, 300), recent = { $gt: new Date(now.getTime() - REPEAT_MS) };
    const known = await Problem.findOneAndUpdate({ _id, alertedAt: recent }, { $inc: { count: 1 }, $set: { seenAt: now } });
    if (known) return;
    // Taking a place in the hour comes before remembering the problem, so a flood of made-up ones can't fill the database.
    const hour = await Problem.findOneAndUpdate({ _id: `hour:${Math.floor(now.getTime() / 3_600_000)}` }, { $inc: { count: 1 }, $set: { seenAt: now } }, { upsert: true, returnDocument: 'after' });
    if (hour.count > HOURLY_LIMIT + 1) return;
    if (hour.count === HOURLY_LIMIT + 1) return await notifyStaff({ title: 'More problems than usual', body: 'Several different things went wrong this hour. The rest are only in the server log.' });
    // Two at once: the second finds the row taken (duplicate key) and stays quiet.
    const before = await Problem.findOneAndUpdate({ _id, alertedAt: { $not: recent } }, { $set: { alertedAt: now, seenAt: now, count: 0 } }, { upsert: true, returnDocument: 'before' });
    const more = before?.count ?? 0;
    await notifyStaff({ title: TITLE[where], body: `${what}${more ? `. It also happened ${more} more ${more === 1 ? 'time' : 'times'} since the last alert` : ''}` });
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) logger.error({ source: 'problems', message: e instanceof Error ? e.message : String(e) });
  }
}
