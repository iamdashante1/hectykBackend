import type { RequestHandler } from 'express';
import { env } from '../config/env.js';
import { payTokenValid } from '../lib/links.js';
import { sendPage } from '../lib/page.js';
import { Invoice } from '../models/Invoice.js';
import { createWipayCheckout, toOrderId, wipayConfigured } from '../services/wipay.js';
import { logger } from '../lib/logger.js';

/** Handlers for routes/pay.ts (wiring, paths and middleware live there). */
export const getById: RequestHandler = async (req, res) => {
  const home = { href: env.APP_URL, label: 'Go to hectyk.com' };
  try {
    const id = String(req.params.id);
    if (!/^[a-f0-9]{24}$/i.test(id) || !payTokenValid(id, req.query.t))
      return sendPage(res, 404, { title: 'This link isn’t valid', body: 'Check you copied the whole link, or ask us for a new one.', tone: 'warn', link: home });
    const inv = await Invoice.findById(id);
    if (!inv) return sendPage(res, 404, { title: 'This link isn’t valid', body: 'We couldn’t find that invoice.', tone: 'warn', link: home });
    if (inv.status === 'paid') return sendPage(res, 200, { title: `${inv.number} is paid`, body: 'Thank you, there’s nothing left to pay on this invoice.', link: home });
    if (inv.status !== 'issued') return sendPage(res, 410, { title: 'This invoice can’t be paid', body: `Invoice ${inv.number} is ${inv.status}. If you think that’s a mistake, reply to our email.`, tone: 'warn', link: home });
    if (!wipayConfigured) return sendPage(res, 503, { title: 'Online payment isn’t available yet', body: 'Please pay by bank transfer, or reply to our email and we’ll help.', tone: 'warn', link: home });
    const orderId = toOrderId(inv.number, inv.wipayOrders.length + 1);
    const { url, transactionId } = await createWipayCheckout({ orderId, totalMinor: inv.total, currency: inv.currency, email: inv.clientEmail, name: inv.clientName, invoiceId: inv.id });
    inv.wipayOrders.push({ orderId, transactionId, total: inv.total } as never);
    await inv.save();
    res.redirect(303, url);
  } catch (e) {
    logger.error({ source: 'pay-link', message: e instanceof Error ? e.message : String(e) });
    sendPage(res, 502, { title: 'We couldn’t start the payment', body: `Please try the link again in a minute. Nothing has been charged.`, tone: 'warn', link: home });
  }
};
