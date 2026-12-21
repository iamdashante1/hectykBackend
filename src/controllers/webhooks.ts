import type { RequestHandler } from 'express';
import { verifyWebhook } from '@clerk/express/webhooks';
import { env } from '../config/env.js';
import { HttpError } from '../lib/errors.js';
import { notify } from '../services/notify.js';
import { forgetUser } from '../services/accounts.js';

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
