import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';

/**
 * Link tokens for people without an account (contract signing, proposal review).
 * - `newLinkToken()`: a random token for a link that can be revoked. Store only `hashToken(token)`; look a record up by that hash.
 * - `signPath()` / `pathSignatureValid()`: a short-lived HMAC for links that need no record (e.g. a 5-minute PDF link).
 */
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const newLinkToken = () => { const token = randomBytes(32).toString('base64url'); return { token, hash: hashToken(token) }; };
/** Tokens are base64url, 43 characters. Anything else is rejected before a database lookup. */
export const linkTokenShape = /^[A-Za-z0-9_-]{43}$/;

const secret = () => env.PAY_LINK_SECRET ?? env.CLERK_SECRET_KEY ?? '';
export const linkSigningReady = () => !!secret();
const mac = (purpose: string, exp: number) => createHmac('sha256', secret()).update(`${purpose}:${exp}`).digest('base64url').slice(0, 32);

/** A keyed one-way mark for a value we want to recognise again without keeping it. */
export const fingerprint = (value: string) => createHmac('sha256', secret()).update(value).digest('hex');

/** `purpose` names exactly what the link opens, e.g. "quote-pdf:<id>:<n>". Returns query params for the link. */
export function signPath(purpose: string, seconds: number) {
  const exp = Math.floor(Date.now() / 1000) + seconds;
  return { exp: String(exp), sig: mac(purpose, exp) };
}
export function pathSignatureValid(purpose: string, exp: unknown, sig: unknown) {
  if (!secret() || typeof exp !== 'string' || typeof sig !== 'string' || !/^\d{1,12}$/.test(exp)) return false;
  if (Number(exp) < Date.now() / 1000) return false;
  const a = Buffer.from(sig), b = Buffer.from(mac(purpose, Number(exp)));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Absolute URL on this API (links in emails and pages). Null when API_PUBLIC_URL is not set: callers refuse honestly. */
export const apiUrl = (path: string) => (env.API_PUBLIC_URL ? `${env.API_PUBLIC_URL.replace(/\/$/, '')}${path}` : null);
