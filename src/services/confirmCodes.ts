import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../lib/errors.js';
import { fingerprint } from '../lib/tokens.js';
import { ConfirmCode } from '../models/ConfirmCode.js';
import { getUserEmail } from './identity.js';
import { notify } from './notify.js';

/**
 * "Enter the code we emailed you", before deleting an account or handing over an organization. Someone who finds a laptop
 * open, or knows the password, still needs the owner's inbox. A code is for one person and one action, works once, for
 * ten minutes, and five wrong tries end it.
 */
const MINUTES = 10, TRIES = 5;
const hashOf = (person: string, action: string, code: string) => fingerprint(`confirm:${person}:${action}:${code}`);

/** Emails a new code; an earlier one for the same thing stops working. Returns the address, partly hidden, for the screen. */
export async function sendCode(person: string, action: string): Promise<string> {
  const email = await getUserEmail(person);
  if (!email) throw new HttpError(503, 'unavailable', 'We couldn’t look up your email address just now. Try again in a minute.');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await ConfirmCode.updateOne({ person, action }, { $set: { hash: hashOf(person, action, code), tries: 0, expiresAt: new Date(Date.now() + MINUTES * 60_000) } }, { upsert: true });
  const r = await notify({ to: email, template: 'verify', data: { code }, dedupeKey: `confirm-code-${randomUUID()}` });
  if (r.status !== 'accepted') {
    await ConfirmCode.deleteOne({ person, action });
    throw new HttpError(503, 'email_failed', 'We couldn’t email you a code just now, so nothing has changed. Try again in a few minutes.');
  }
  return email.replace(/^(.)[^@]*/, '$1•••');
}

/** Passes once for the right code. Each look counts as a try first, so guesses sent at the same moment can't get extra ones. */
export async function spendCode(person: string, action: string, code: string | undefined): Promise<void> {
  if (!code) throw new HttpError(422, 'code_required', 'Enter the 6-digit code we emailed you. If you weren’t asked for one, refresh the page and try again.');
  const c = await ConfirmCode.findOneAndUpdate({ person, action, tries: { $lt: TRIES }, expiresAt: { $gt: new Date() } }, { $inc: { tries: 1 } }, { returnDocument: 'after' });
  if (!c) throw new HttpError(422, 'code_expired', 'That code no longer works. Ask for a new one.');
  const right = timingSafeEqual(Buffer.from(c.hash), Buffer.from(hashOf(person, action, code)));
  if (right && (await ConfirmCode.deleteOne({ _id: c._id, hash: c.hash })).deletedCount) return;
  throw new HttpError(422, 'wrong_code', c.tries >= TRIES ? 'That code isn’t right, and that was the last try. Ask for a new one.' : 'That code isn’t right. Check the newest email from us.');
}
