import { greetingName } from '../lib/greeting.js';
import type { RequestHandler } from 'express';
import { verifyWebhook } from '@clerk/express/webhooks';
import { env } from '../config/env.js';
import { HttpError } from '../lib/errors.js';
import { notify } from '../services/notify.js';
import { handleEmailEvent, signatureValid } from '../services/emailEvents.js';
import { sendClerkEmail } from '../services/clerkEmails.js';
import { flagOn } from '../services/flags.js';
import { moveSubscription, subscribeAccount } from '../services/newsletter.js';
import { forgetUser } from '../services/accounts.js';
import { banIfKnown } from '../services/bans.js';
import { claimByEmail } from '../services/projectClaims.js';
import { isStaffRole, stopBeingClient, stopStaffAlerts } from '../services/staffAccounts.js';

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
      const verified = primary?.verification?.status === 'verified';
      // Clients get the newsletter from the start and can turn it off (Settings, or any issue). Studio staff don't.
      const staff = isStaffRole(u.public_metadata);
      // A banned client starting again with the same address: no welcome, no newsletter, and nothing handed over.
      if (primary && verified && !staff && await banIfKnown(u.id, primary.email_address)) return void res.status(204).end();
      if (primary && verified && !staff && (await flagOn('newsletter-new-accounts'))) await subscribeAccount(u.id, primary.email_address);
      if (primary && verified && !staff) await claimByEmail(req, u.id, primary.email_address);
      // The welcome email is about the client portal, which staff don't use.
      if (primary && verified && !staff)
        await notify({
          to: primary.email_address,
          template: 'welcome',
          data: { client_name: greetingName([u.first_name, u.last_name].filter(Boolean).join(' ')) || primary.email_address.split('@')[0]!, dashboard_url: `${env.APP_URL}/portal` },
          dedupeKey: `welcome-${u.id}`,
        });
    }
    // Names and emails are always read live from Clerk (services/identity.ts), so user.updated only moves the newsletter subscription.
    if (evt.type === 'user.updated') {
      const p = evt.data.email_addresses.find((e) => e.id === evt.data.primary_email_address_id);
      // Made admin or team in Clerk itself: same as in the app, they stop being a client.
      if (isStaffRole(evt.data.public_metadata)) await stopBeingClient(evt.data.id, p?.email_address);
      else {
        await stopStaffAlerts(evt.data.id); // access taken away in Clerk itself
        if (p?.verification?.status === 'verified') {
          await banIfKnown(evt.data.id, p.email_address);
          await moveSubscription(evt.data.id, p.email_address);
        }
      }
    }
    if (evt.type === 'email.created') await sendClerkEmail(evt.data);
    if (evt.type === 'user.deleted' && evt.data.id) await forgetUser(evt.data.id);
    res.status(204).end();
  } catch (e) { next(e); }
};

export const postResend: RequestHandler = async (req, res, next) => {
  try {
    if (!env.RESEND_WEBHOOK_SECRET) throw new HttpError(503, 'not_configured', 'Resend webhook secret is not configured');
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), id = req.header('svix-id');
    if (!signatureValid(body, { id, timestamp: req.header('svix-timestamp'), signature: req.header('svix-signature') }, env.RESEND_WEBHOOK_SECRET)) throw new HttpError(400, 'bad_signature', 'Invalid webhook signature');
    let event: unknown;
    try { event = JSON.parse(body.toString('utf8')); } catch { throw new HttpError(400, 'bad_request', 'Not JSON'); }
    await handleEmailEvent(id!, event);
    res.status(204).end();
  } catch (e) { next(e); }
};
