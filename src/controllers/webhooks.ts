import type { RequestHandler } from 'express';
import { z } from 'zod';
import { verifyWebhook } from '@clerk/express/webhooks';
import { env } from '../config/env.js';
import { HttpError } from '../lib/errors.js';
import { sendPage } from '../lib/page.js';
import { payLink, portalLink } from '../lib/links.js';
import { Invoice, Payment } from '../models/Invoice.js';
import { money, notify } from '../services/notify.js';
import { hashMatches, toWipayTotal, wipayConfigured } from '../services/wipay.js';
import { recordVerifiedWipayPayment } from '../services/payments.js';
import { forgetUser } from '../services/accounts.js';
import { logger } from '../lib/logger.js';

/** Handlers for routes/webhooks.ts (wiring, paths and middleware live there). */
export const postClerk: RequestHandler = async (req, res, next) => {
  try {
    if (!env.CLERK_WEBHOOK_SIGNING_SECRET) throw new HttpError(503, 'not_configured', 'Clerk webhook secret is not configured');
    let evt;
    try { evt = await verifyWebhook(req, { signingSecret: env.CLERK_WEBHOOK_SIGNING_SECRET }); }
    catch { throw new HttpError(400, 'bad_signature', 'Invalid webhook signature'); }

    if (evt.type === 'user.created') {
      const u = evt.data;
      const primary = u.email_addresses.find((e) => e.id === u.primary_email_address_id);
      // The template fires on "account created AND email verified": social sign-ups arrive verified, and email
      // sign-ups are verified by the code step before Clerk creates the user.
      if (primary && primary.verification?.status === 'verified')
        await notify({
          to: primary.email_address,
          template: 'welcome',
          data: { client_name: u.first_name || primary.email_address.split('@')[0]!, dashboard_url: `${env.APP_URL}/portal` },
          dedupeKey: `welcome-${u.id}`,
        });
    }
    // Names and emails are always read live from Clerk (services/identity.ts), so user.updated needs no local copy refreshed.
    if (evt.type === 'user.deleted' && evt.data.id) await forgetUser(evt.data.id);
    res.status(204).end();
  } catch (e) { next(e); }
};

/**
 * WiPay sends the customer's browser back here (GET) after checkout. This is the only place an invoice becomes paid.
 * Nothing in the query string is trusted except as a lookup key: the order, its transaction id and the amount come from
 * what we stored when the checkout was created, and the hash must match md5(transaction_id + our total + api key).
 * Always ends in a redirect to the portal so the customer lands somewhere useful, whatever happened.
 */
export const getWipayReturn: RequestHandler = async (req, res) => {
  const back = (invoiceId: string | null, result: 'success' | 'failed' | 'error' | 'review') => {
    if (env.PORTAL_ENABLED) return res.redirect(303, `${env.APP_URL}/portal/invoices${invoiceId ? `/${invoiceId}` : ''}?checkout=${result}`);
    // No portal to land on: show the outcome right here.
    const home = { href: env.APP_URL, label: 'Go to hectyk.com' };
    if (result === 'success') return sendPage(res, 200, { title: 'Payment received', body: 'Thank you. A receipt is on its way to your email.', link: home });
    if (result === 'review') return sendPage(res, 200, { title: 'Payment received', body: 'Thank you. We need to check one detail on our side and will be in touch shortly. You don’t need to pay again.', tone: 'warn', link: home });
    if (result === 'failed') return sendPage(res, 200, { title: 'Payment didn’t go through', body: 'Nothing was charged. You can try again from the same payment link, or reply to our email for another way to pay.', tone: 'warn', link: home });
    return sendPage(res, 400, { title: 'Something went wrong', body: 'We couldn’t confirm this payment. If you were charged, reply to our email and we’ll sort it out.', tone: 'warn', link: home });
  };
  try {
    const q = z.object({ order_id: z.string().min(1).max(64), transaction_id: z.string().min(1).max(100), status: z.string().max(20), hash: z.string().max(64).optional() }).safeParse(req.query);
    if (!q.success || !wipayConfigured) return back(null, 'error');
    const { order_id: orderId, transaction_id: transactionId, status, hash } = q.data;
    const invoice = await Invoice.findOne({ 'wipayOrders.orderId': orderId });
    const order = invoice?.wipayOrders.find((o) => o.orderId === orderId);
    // Unknown order: log it for a human to reconcile, but do not reveal anything to the caller.
    if (!invoice || !order) { logger.error({ source: 'wipay', message: 'return for unknown order', orderId }); return back(null, 'error'); }

    if (status !== 'success') {
      // Unsigned by WiPay, so it changes nothing; it only earns one courtesy email per checkout, and only for the
      // transaction we started on an invoice that is still waiting for payment.
      if (transactionId === order.transactionId && invoice.status === 'issued' && !(await Payment.exists({ invoiceId: invoice._id, status: 'paid' })))
        await notify({
          to: invoice.clientEmail, recipientId: invoice.clerkUserId, template: 'pay-failed', dedupeKey: `pay-failed-${orderId}`,
          data: { invoice_number: invoice.number, balance: money(order.total, invoice.currency), currency: invoice.currency, dashboard_url: payLink(invoice.id) ?? portalLink(`/invoices/${invoice.id}`) },
        });
      return back(invoice.id, 'failed');
    }

    // Believe nothing until the signature checks out, whatever state the invoice is in.
    const total = toWipayTotal(order.total);
    if (transactionId !== order.transactionId || !hashMatches(hash, order.transactionId, total)) {
      logger.error({ source: 'wipay', message: 'hash or transaction mismatch', orderId, invoice: invoice.number });
      return back(invoice.id, 'error');
    }
    // Verified. Recording is shared with the reconcile job and idempotent: a refresh or a second return is harmless, and money
    // for an invoice that can no longer take it is kept for staff review rather than lost (services/payments.ts).
    const outcome = await recordVerifiedWipayPayment(invoice, order, 'return');
    if (outcome === 'review') return back(invoice.id, 'review');
    return back(invoice.id, 'success');
  } catch (e) {
    logger.error({ source: 'wipay', message: 'return handler failed', error: String(e) });
    return back(null, 'error');
  }
};
