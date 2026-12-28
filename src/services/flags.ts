import type { RequestHandler } from 'express';
import { HttpError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { Flag } from '../models/Flag.js';

/**
 * Server flags: parts of the product staff can switch off and on without a deploy (PATCH /api/staff/flags/:key, from the app).
 * To add one: add it here, then put `whenOn('key')` on its route, `flag: 'key'` on its job, or check `flagOn('key')`.
 * Everything is on until someone switches it off, except what says `startsOff`.
 */
export const FLAGS = {
  enquiries: { group: 'Website', label: 'Contact form', about: 'New enquiries from the website', off: 'We aren’t taking enquiries through the website right now. Please email us instead.' },
  quotes: { group: 'Website', label: 'Quote requests', about: 'Asking for a quote from the pricing tools', off: 'We aren’t taking quote requests right now. Please check back soon.' },
  'newsletter-signup': { group: 'Website', label: 'Newsletter sign-up', about: 'The sign-up form on the website', off: 'Newsletter sign-up is closed for now. Please check back soon.' },
  promotions: { group: 'Website', label: 'Promotions', about: 'The running promo on the website, in the portal and for new enquiries. Discounts people already hold still count.' },
  referrals: { group: 'Client portal', label: 'Referrals', about: 'Clients’ links for introducing someone. Free months already under way still arrive.', off: 'Referrals are closed right now.', startsOff: true },
  'project-requests': { group: 'Client portal', label: 'New project requests', about: 'Clients sending a brief', off: 'We aren’t taking new project requests right now. Send us a support message if it’s urgent.' },
  meetings: { group: 'Client portal', label: 'Meeting requests', about: 'Clients asking for a meeting. You can still schedule them.', off: 'Meeting requests are paused right now. Please check back soon.' },
  support: { group: 'Client portal', label: 'Support requests', about: 'Clients opening a new request', off: 'Support requests are paused right now. Please email us instead.' },
  uploads: { group: 'Client portal', label: 'File uploads', about: 'Clients adding files. Downloads keep working.', off: 'File uploads are paused right now. Please check back soon.' },
  'team-invites': { group: 'Client portal', label: 'Invitations', about: 'Clients inviting people to their organization', off: 'Invitations are paused right now. Please check back soon.' },
  'invoice-reminders': { group: 'Automatic', label: 'Invoice reminders', about: 'Emails about invoices that are due or late' },
  'meeting-reminders': { group: 'Automatic', label: 'Meeting reminders', about: 'Emails before a meeting' },
  'problem-alerts': { group: 'Automatic', label: 'Problem alerts', about: 'A notification to the team when the website or the API has an error' },
  'project-removals': { group: 'Automatic', label: 'Removing cancelled projects', about: 'Removes a project 90 days after it is cancelled, and deletes removed ones 30 days later' },
  'newsletter-new-accounts': { group: 'Automatic', label: 'Newsletter for new clients', about: 'New client accounts are subscribed when they join' },
} as const satisfies Record<string, { group: string; label: string; about: string; off?: string; startsOff?: true }>;
export type FlagKey = keyof typeof FLAGS;
export const FLAG_KEYS = Object.keys(FLAGS) as FlagKey[];
export const isFlagKey = (k: string): k is FlagKey => Object.hasOwn(FLAGS, k);

/** Read at most every few seconds. The instance that makes a change sees it at once, any other within this time. */
const TTL_MS = 10_000;
type Row = { on: boolean; message?: string | null; changedBy?: string | null; updatedAt: Date };
let rows = new Map<string, Row>(), readAt = 0, reading: Promise<void> | null = null;

async function read() {
  try {
    rows = new Map((await Flag.find().lean()).map((f) => [f._id, f]));
  } catch (e) {
    // Keep what we last knew: a database hiccup must not switch things on or off.
    logger.error({ source: 'flags', message: e instanceof Error ? e.message : String(e) });
  }
  readAt = Date.now();
}
async function current() {
  if (Date.now() - readAt > TTL_MS) await (reading ??= read().finally(() => { reading = null; }));
  return rows;
}
export const forgetFlags = () => { readAt = 0; };

const byDefault = (key: FlagKey) => !('startsOff' in FLAGS[key]);
export const flagOn = async (key: FlagKey) => (await current()).get(key)?.on ?? byDefault(key);

/** Every flag as staff see it. */
export async function listFlags() {
  const now = await current();
  return FLAG_KEYS.map((key) => {
    const f: { group: string; label: string; about: string; off?: string } = FLAGS[key], r = now.get(key);
    return { key, group: f.group, label: f.label, about: f.about, on: r?.on ?? byDefault(key), defaultMessage: f.off, message: r?.message || undefined, changedBy: r?.changedBy ?? undefined, changedAt: r?.updatedAt };
  });
}

/** `message` undefined leaves it as it was; empty goes back to the flag's own words. */
export async function setFlag(key: FlagKey, on: boolean, message: string | undefined, by: string) {
  await Flag.updateOne({ _id: key }, { $set: { on, changedBy: by, ...(message ? { message } : {}) }, ...(message === '' ? { $unset: { message: 1 as const } } : {}) }, { upsert: true });
  forgetFlags();
  return (await listFlags()).find((f) => f.key === key)!;
}

/**
 * Route guard: refuses with a clear message while the flag is off. Signed-in staff get through, so they can check their work
 * (public forms don't know who is asking, so those close for everyone).
 */
export const whenOn = (key: FlagKey): RequestHandler => async (req, _res, next) => {
  try {
    const role = req.principal?.role;
    if (role === 'admin' || role === 'team' || (await flagOn(key))) return next();
    const f: { label: string; off?: string } = FLAGS[key];
    next(new HttpError(503, 'feature_off', rows.get(key)?.message || f.off || 'This is switched off right now.'));
  } catch (e) { next(e); }
};
