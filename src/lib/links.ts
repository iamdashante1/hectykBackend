import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { wipayConfigured } from '../services/wipay.js';

/** A client-facing link: into the portal when it's live, otherwise the public website (never a dead portal page). */
export const portalLink = (path = '') => (env.PORTAL_ENABLED ? `${env.APP_URL}/portal${path}` : env.APP_URL);

const secret = () => env.PAY_LINK_SECRET ?? env.CLERK_SECRET_KEY ?? '';
const sign = (invoiceId: string) => createHmac('sha256', secret()).update(`pay:${invoiceId}`).digest('base64url').slice(0, 32);

/** Pay links need WiPay, a public API address for the customer's browser, and a signing secret. */
export const payLinksAvailable = () => wipayConfigured && !!env.API_PUBLIC_URL && !!secret();

/** A link that never expires: opening it starts a fresh card checkout for the invoice. Null when payments aren't set up. */
export const payLink = (invoiceId: string) =>
  payLinksAvailable() ? `${env.API_PUBLIC_URL!.replace(/\/$/, '')}/api/pay/${invoiceId}?t=${sign(invoiceId)}` : null;

export function payTokenValid(invoiceId: string, token: unknown) {
  if (typeof token !== 'string' || !secret()) return false;
  const a = Buffer.from(token), b = Buffer.from(sign(invoiceId));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Clients without a portal account have ids like "local_<mongo id>"; they're stored in our own Client collection. */
export const LOCAL_PREFIX = 'local_';
export const isLocalClient = (id?: string | null) => !!id?.startsWith(LOCAL_PREFIX);
