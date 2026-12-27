import type { Response } from 'express';
import { env } from '../config/env.js';
import { HttpError } from '../lib/errors.js';
import { isLocalClient, LOCAL_PREFIX } from '../lib/links.js';
import { sendPage } from '../lib/page.js';
import { fingerprint } from '../lib/tokens.js';
import { Client } from '../models/Admin.js';
import { Ban } from '../models/Ban.js';
import { Membership } from '../models/Team.js';
import { ownInUse, personOf } from './orgs.js';

/**
 * Banning a client. The lock itself is in middleware/auth.ts and goes by this record on every request, so it works at once and
 * covers routes added later. Banning a person closes every organization they own to everyone in it; banning an extra organization (its
 * own id) closes only that one; banning a member stops only them.
 * Nothing of theirs is cancelled or deleted: staff decide that, and lifting the ban puts everything back.
 */
export const hashEmail = (email: string) => fingerprint(`ban:${email.trim().toLowerCase()}`);

/** What a banned person is still sent: what they owe, how to sign in and see it, and the ban itself. Everything else stops. */
const MONEY = new Set(['invoice', 'paid', 'refund', 'due-soon', 'overdue']);
const STILL_SENT = new Set(['account-suspended', 'account-restored', 'account-closed', 'verify', 'reset', 'pw-changed', 'signin', 'email-changed']);

export const isBannedEmail = async (email: string | null | undefined) => !!email && !!(await Ban.exists({ emailHashes: hashEmail(email) }));

/** The account is banned, or the person who owns it is. Being in someone else's banned organization doesn't count: only that one is closed to them. */
export async function isBannedAccount(id: string | null | undefined) {
  if (!id) return false;
  return !!(await Ban.exists({ clerkUserId: { $in: [id, await personOf(id)] } }));
}
export const isBanned = async (who: { account?: string | null; email?: string | null }) => (await isBannedAccount(who.account)) || (await isBannedEmail(who.email));

/** Someone with nothing of their own, whose every organization is banned: there is nothing they could open. */
async function lockedOut(person: string) {
  const accounts = (await Membership.find({ memberId: person }).select('ownerId').lean()).map((m) => m.ownerId);
  if (!accounts.length || !(await Promise.all(accounts.map(isBannedAccount))).every(Boolean)) return false;
  return !(await ownInUse(person));
}

export async function mayEmail(to: string, recipientId: string | undefined, template: string) {
  if (STILL_SENT.has(template)) return true;
  if (recipientId && await lockedOut(recipientId)) return false;
  if (!(await isBanned({ account: recipientId, email: to }))) return true;
  // Invoices still go to the account's owner. Members don't get them: they can't open them (services/teamNotify.ts).
  return MONEY.has(template);
}

/** Before staff send a banned client something to sign or accept: they couldn't open it. */
export async function refuseIfBanned(who: { account?: string | null; email?: string | null }) {
  if (await isBanned(who)) throw new HttpError(409, 'client_banned', 'This client is banned, so they can’t open it. Lift the ban first.');
}

/** An emailed link opened by a banned client. Returns whether it was refused. */
export async function bannedLink(res: Response, who: { account?: string | null; email?: string | null }): Promise<boolean> {
  if (!(await isBanned(who))) return false;
  sendPage(res, 403, { title: 'This account is suspended', body: 'You can’t answer this while your account with us is suspended. Reply to our email if you think this is a mistake.', tone: 'warn', link: { href: env.APP_URL, label: 'Go to hectyk.com' } });
  return true;
}

/** Someone signed up, or changed their address, using one that is banned: their account is banned too. */
export async function banIfKnown(id: string, email: string | null | undefined): Promise<boolean> {
  if (!email) return false;
  const hash = hashEmail(email);
  const own = await Ban.findOne({ clerkUserId: id }).select('_id').lean();
  if (own) { await Ban.updateOne({ _id: own._id }, { $addToSet: { emailHashes: hash } }); return true; } // a banned person's new address
  const from = await Ban.findOne({ emailHashes: hash }).lean();
  if (!from) return false;
  await Ban.updateOne({ clerkUserId: id }, { $setOnInsert: { emailHashes: [hash], reason: from.reason, by: from.by, root: from.root ?? from.clerkUserId } }, { upsert: true })
    .catch((e) => { if ((e as { code?: number }).code !== 11000) throw e; }); // two requests at once: one of them wrote it
  return true;
}

export interface BanInput { reason?: string; note?: string }
/** Bans, or changes what an existing ban says. `isNew` is true only for the one call that made it. */
export async function ban(id: string, emails: (string | null | undefined)[], by: string, b: BanInput) {
  const emailHashes = [...new Set(emails.filter((e): e is string => !!e).map(hashEmail))];
  const words = { reason: b.reason ?? '', note: b.note ?? '' };
  try {
    return { ban: await Ban.create({ clerkUserId: id, emailHashes, by, ...words }), isNew: true };
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e;
    return { ban: await Ban.findOneAndUpdate({ clerkUserId: id }, { $set: words, $addToSet: { emailHashes: { $each: emailHashes } } }, { returnDocument: 'after' }), isNew: false };
  }
}

/** Lifts it everywhere it reached: the account itself, and any other they opened with the same address. */
export async function lift(id: string): Promise<boolean> {
  const b = await Ban.findOne({ clerkUserId: id }).lean();
  if (!b) return false;
  const root = b.root ?? id;
  return (await Ban.deleteMany({ $or: [{ clerkUserId: { $in: [root, id] } }, { root }] })).deletedCount > 0;
}

/** Every address we know for a client: their login's, and what we wrote down ourselves. */
export async function addressesOf(id: string, login?: string | null) {
  const local = isLocalClient(id) ? await Client.findById(id.slice(LOCAL_PREFIX.length)).select('email').lean().catch(() => null) : null;
  const linked = await Client.find({ linkedTo: id }).select('email').lean();
  return [login, local?.email, ...linked.map((c) => c.email)];
}
