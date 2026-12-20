import { createHash, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { HttpError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/**
 * WiPay hosted checkout (Payments API). Flow: we POST a payment request, WiPay returns a hosted-page URL, the customer
 * pays there, and WiPay sends their browser back to our response_url with the result. A 200 from the request only means
 * a checkout session exists; money is confirmed ONLY by the response hash checked on the server.
 * Docs: https://docs.wipayfinancial.com/payments-api/payment-request and .../transaction-response
 */
export const wipayConfigured = Boolean(env.WIPAY_ACCOUNT_NUMBER && env.WIPAY_API_KEY && env.API_PUBLIC_URL);

/** Live and sandbox plugin base URLs follow the pattern https://<cc>[sb].wipayfinancial.com/plugins. */
export const wipayBase = () => `https://${env.WIPAY_COUNTRY_CODE.toLowerCase()}${env.WIPAY_ENVIRONMENT === 'sandbox' ? 'sb' : ''}.wipayfinancial.com/plugins`;

/** Our money is integer minor units; WiPay wants a decimal string with exactly two places. */
export const toWipayTotal = (minor: number) => (minor / 100).toFixed(2);

/** hash = md5(transaction_id + original_total + api_key). original_total is OUR amount (2 dp), never the echoed one. */
export const wipayHash = (transactionId: string, originalTotal: string, apiKey: string) =>
  createHash('md5').update(`${transactionId}${originalTotal}${apiKey}`).digest('hex');

export function hashMatches(given: string | undefined, transactionId: string, originalTotal: string): boolean {
  if (!given || !env.WIPAY_API_KEY) return false;
  const want = Buffer.from(wipayHash(transactionId, originalTotal, env.WIPAY_API_KEY).toLowerCase());
  const got = Buffer.from(given.toLowerCase());
  return want.length === got.length && timingSafeEqual(want, got);
}

/** order_id must match ^[a-zA-Z0-9_-]+$ without a leading/trailing - or _ ; WiPay recommends at most 16 characters. */
export const toOrderId = (invoiceNumber: string, attempt: number) => {
  const clean = invoiceNumber.replace(/[^a-zA-Z0-9_-]/g, '').replace(/^[-_]+|[-_]+$/g, '');
  return `${clean}-${attempt}`;
};

export interface PaymentRequest { orderId: string; totalMinor: number; currency: string; email: string; name?: string; invoiceId: string }

export async function createWipayCheckout(r: PaymentRequest): Promise<{ url: string; transactionId: string }> {
  if (!wipayConfigured) throw new HttpError(503, 'not_configured', 'Online payment is not available yet');
  const [fname, ...rest] = (r.name ?? '').trim().split(/\s+/);
  const body = {
    account_number: Number(env.WIPAY_ACCOUNT_NUMBER),
    country_code: env.WIPAY_COUNTRY_CODE,
    currency: r.currency,
    total: toWipayTotal(r.totalMinor),
    order_id: r.orderId,
    origin: 'hectyk-portal',
    response_url: `${env.API_PUBLIC_URL!.replace(/\/$/, '')}/api/webhooks/wipay/return`,
    fee_structure: env.WIPAY_FEE_STRUCTURE,
    method: 'credit_card_co',
    environment: env.WIPAY_ENVIRONMENT,
    email: r.email,
    data: JSON.stringify({ invoiceId: r.invoiceId }),
    ...(fname ? { fname: fname.slice(0, 30) } : {}),
    ...(fname && rest.length ? { lname: rest.join(' ').slice(0, 30) } : {}),
  };
  let res: Response;
  try {
    res = await fetch(`${wipayBase()}/payments/request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new HttpError(502, 'payment_provider_unreachable', 'The payment provider could not be reached. Try again in a moment.');
  }
  const json = (await res.json().catch(() => null)) as { url?: string; message?: string; transaction_id?: string } | null;
  if (!res.ok || !json?.url || !json.transaction_id) {
    logger.error({ source: 'wipay', message: 'payment request rejected', status: res.status, detail: json?.message });
    throw new HttpError(502, 'payment_provider_error', 'The payment provider did not accept the request.');
  }
  return { url: json.url, transactionId: json.transaction_id };
}

/** Server-side lookups need a WAPI key (separate from the Payments API key used for the response hash). */
export const wapiConfigured = Boolean(env.WIPAY_WAPI_KEY && env.WIPAY_ACCOUNT_NUMBER);
const wapiBase = () => `https://${env.WIPAY_COUNTRY_CODE.toLowerCase()}${env.WIPAY_ENVIRONMENT === 'sandbox' ? 'sb' : ''}.wipayfinancial.com/wapi`;

export interface RetrievedTransaction { status: string; transactionId: string; orderId: string; total: string; currency: string }

/**
 * GET /wapi/transactions/{id} (docs: wapi/transactions/retrieveTransaction), authenticated with X-WAPI-Key.
 * Returns null when WiPay has no such transaction for us (400/403/404); throws on network or server errors so a
 * caller retries later rather than concluding anything. The response is believed because we made an authenticated
 * HTTPS call to WiPay ourselves; callers still match every field against what we stored.
 */
export async function retrieveTransaction(transactionId: string): Promise<RetrievedTransaction | null> {
  if (!wapiConfigured) throw new HttpError(503, 'not_configured', 'WiPay lookups are not configured');
  const res = await fetch(`${wapiBase()}/transactions/${encodeURIComponent(transactionId)}`, {
    headers: { Accept: 'application/json', 'X-WAPI-Key': env.WIPAY_WAPI_KEY! }, signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 400 || res.status === 403 || res.status === 404) return null;
  if (!res.ok) throw new Error(`WiPay retrieve ${res.status}`);
  const json = (await res.json().catch(() => null)) as { data?: Record<string, unknown> } | null;
  const d = json?.data;
  if (!d || typeof d.status !== 'string' || typeof d.transaction_id !== 'string') throw new Error('WiPay retrieve: unexpected response');
  return { status: d.status, transactionId: d.transaction_id, orderId: String(d.order_id ?? ''), total: String(d.total ?? ''), currency: String(d.currency ?? '') };
}
