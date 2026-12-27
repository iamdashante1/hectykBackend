import { DeviceToken } from '../models/Admin.js';
import { Notification } from '../models/Desk.js';
import { Preference } from '../models/Work.js';
import { logger } from '../lib/logger.js';
import type { EmailCategory } from './notify.js';
import { personOf } from './orgs.js';

/** Notifications addressed to the whole studio team live under this id; every staff member's inbox includes them. */
export const STAFF_INBOX = 'staff';

const log = (source: string, e: unknown) => logger.error({ source, message: e instanceof Error ? e.message : String(e) });

type Note = { title: string; body?: string; url?: string };
/** The Notification model refuses longer text, and a refused notice would be lost. */
const cut = (t: string, max: number) => (t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t);
const fit = (n: Note): Note => ({ ...n, title: cut(n.title, 200), ...(n.body ? { body: cut(n.body, 500) } : {}) });

/**
 * Creates an in-app notification for a client. Never throws: a failed notification must not undo the action behind it.
 * `category` makes it one the person can switch off in Settings (Notifications, "In the portal"); leave it out for notices
 * that always appear: invoices issued or cancelled, payments, replies to their own request, changes to who is in their organization.
 * `to` is a person, or an account: then its owner hears. `account` is the organization it is about, when `to` is one of its members.
 */
export async function pushNotification(to: string | undefined, n: Note, category?: EmailCategory, account = to) {
  if (!to) return;
  try {
    const clerkUserId = await personOf(to);
    if (category && (await Preference.exists({ clerkUserId, [`inbox.${category}`]: false }))) return;
    await Notification.create({ clerkUserId, accountId: account, ...fit(n) });
  } catch (e) { log('notification', e); }
}

/**
 * Tells the studio team something arrived (enquiry, support request, meeting request, quote, payment): an in-app
 * notification in the shared staff inbox, plus a phone push to every staff device that registered for it.
 * `url` is an admin-app route, e.g. "/(app)/enquiry/<id>". Never throws.
 */
export async function notifyStaff(n: Note) {
  try { await Notification.create({ clerkUserId: STAFF_INBOX, ...fit(n) }); }
  catch (e) { log('notification', e); }
  try {
    const tokens = (await DeviceToken.find({ staff: true }).select('token').lean()).map((t) => t.token);
    await sendExpoPush(tokens, fit(n));
  } catch (e) { log('push', e); }
}

/** The same for some of the team only, in their own inbox and on their phones: something only admins can do. Never throws. */
export async function notifyPeople(ids: string[], n: Note) {
  try { await Notification.insertMany(ids.map((clerkUserId) => ({ clerkUserId, ...fit(n) }))); }
  catch (e) { log('notification', e); }
  try { await sendExpoPush((await DeviceToken.find({ staff: true, clerkUserId: { $in: ids } }).select('token').lean()).map((t) => t.token), fit(n)); }
  catch (e) { log('push', e); }
}

/** Sends through Expo's push service (it relays to FCM/APNs). Batches of 100; tokens Expo reports as gone are removed. */
async function sendExpoPush(tokens: string[], n: Note) {
  if (!tokens.length || process.env.VITEST) return;
  for (let i = 0; i < tokens.length; i += 100) {
    const batch = tokens.slice(i, i + 100);
    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(batch.map((to) => ({ to, title: n.title, body: n.body, data: n.url ? { url: n.url } : undefined, sound: 'default' }))),
    });
    if (!res.ok) { log('push', `Expo push ${res.status}`); continue; }
    const json = (await res.json().catch(() => null)) as { data?: { status: string; details?: { error?: string } }[] } | null;
    const gone = batch.filter((_, k) => json?.data?.[k]?.details?.error === 'DeviceNotRegistered');
    if (gone.length) await DeviceToken.deleteMany({ token: { $in: gone } });
  }
}
