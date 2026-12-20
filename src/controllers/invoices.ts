import type { RequestHandler } from 'express';
import type { Request } from 'express';
import { HttpError, forbidden, notFound } from '../lib/errors.js';
import { ownerOf, scopeUserId } from '../lib/access.js';
import { Invoice, Payment } from '../models/Invoice.js';
import { formatRef, nextSeq } from '../models/Counter.js';
import { audit } from '../lib/audit.js';
import { payLink, portalLink } from '../lib/links.js';
import { pushNotification } from '../services/push.js';
import { day, money, notify } from '../services/notify.js';
import { createWipayCheckout, toOrderId, wipayConfigured } from '../services/wipay.js';
import { createSchema } from '../schemas/invoices.js';

/** Handlers for routes/invoices.ts (wiring, paths and middleware live there). */
export const nextNumber = async () => formatRef('HX', await nextSeq('invoice'));

/** Loads an invoice the caller may see. A client's "not yours" is the same 404 as "does not exist", so ids can't be probed. */
export async function loadVisible(req: Request) {
  const inv = await Invoice.findById(req.params.id).catch(() => null);
  const staff = req.principal!.role !== 'client';
  if (!inv || (!staff && (inv.clerkUserId !== ownerOf(req) || inv.status === 'draft'))) throw notFound('Invoice');
  return inv;
}

/** A card checkout opened in the last half hour may still be on the customer's screen. Settling the invoice another way now would
 *  make their payment land on a closed invoice, so staff must say they know ({ confirm: true }). */
export const CHECKOUT_WINDOW_MS = 30 * 60_000;

export function assertNoOpenCheckout(inv: { wipayOrders: { createdAt?: Date | null }[] }, req: Request) {
  const open = inv.wipayOrders.some((o) => o.createdAt && Date.now() - new Date(o.createdAt).getTime() < CHECKOUT_WINDOW_MS);
  if (open && req.body?.confirm !== true)
    throw new HttpError(409, 'checkout_in_progress', 'The client opened a card payment in the last 30 minutes and may still be paying. Confirm to continue; their payment will then be flagged for review.');
}

// The owner id always comes from the verified session, never from the request.
export const getInvoices: RequestHandler = async (req, res, next) => {
  try {
    // Staff without ?clientId= see every client's invoices, drafts included; everyone else only their own issued ones.
    const all = req.principal!.role !== 'client' && typeof req.query.clientId !== 'string';
    const filter: Record<string, unknown> = all ? (typeof req.query.status === 'string' ? { status: req.query.status } : {}) : { clerkUserId: scopeUserId(req), ...(req.principal!.role === 'client' ? { status: { $ne: 'draft' } } : {}) };
    res.json({ data: await Invoice.find(filter).sort({ createdAt: -1 }).limit(200) });
  } catch (e) { next(e); }
};

// ---- staff: card payments that landed on an invoice that could not take them ----
export const getPaymentsReview: RequestHandler = async (_req, res, next) => {
  try {
    const rows = await Payment.find({ status: 'needs_review' }).sort({ createdAt: -1 }).limit(100);
    const invoices = await Invoice.find({ _id: { $in: rows.map((r) => r.invoiceId) } }).select('number status clientName clientEmail');
    const byId = new Map(invoices.map((i) => [i.id, i]));
    res.json({ data: rows.map((r) => ({ _id: r.id, amount: r.amount, currency: r.currency, transactionId: r.providerOrderId, createdAt: r.createdAt, invoice: byId.get(String(r.invoiceId)) ? { _id: String(r.invoiceId), number: byId.get(String(r.invoiceId))!.number, status: byId.get(String(r.invoiceId))!.status, clientName: byId.get(String(r.invoiceId))!.clientName, clientEmail: byId.get(String(r.invoiceId))!.clientEmail } : null })) });
  } catch (e) { next(e); }
};

// Admin has refunded the customer in the WiPay dashboard: close the review item. This does not move any money.
export const postPaymentsByPaymentIdResolve: RequestHandler = async (req, res, next) => {
  try {
    const pay = await Payment.findById(req.params.paymentId).catch(() => null);
    if (!pay) throw notFound('Payment');
    if (pay.status !== 'needs_review') throw new HttpError(409, 'invalid_state', 'This payment is not waiting for review');
    pay.status = 'refunded';
    pay.refundedAmount = pay.amount;
    await pay.save();
    await audit(req, 'payment.resolve', pay.id, `Payment ${pay.providerOrderId} resolved as refunded`);
    res.json({ data: { _id: pay.id, status: pay.status } });
  } catch (e) { next(e); }
};

export const getById: RequestHandler = async (req, res, next) => {
  try { res.json({ data: await loadVisible(req) }); } catch (e) { next(e); }
};

// ---- staff only ----
export const postInvoices: RequestHandler = async (req, res, next) => {
  try {
    const b = createSchema.parse(req.body);
    const total = b.lineItems.reduce((s, l) => s + l.quantity * l.unitAmount, 0); // authoritative total
    const inv = await Invoice.create({ ...b, number: await nextNumber(), total, status: 'draft' });
    await audit(req, 'invoice.create', inv.id, `Draft ${inv.number} for ${inv.clientName}`);
    res.status(201).json({ data: inv });
  } catch (e) { next(e); }
};

// Drafts can be edited freely; once issued an invoice is immutable (void it and issue a new one instead).
export const patchById: RequestHandler = async (req, res, next) => {
  try {
    const b = createSchema.omit({ clerkUserId: true }).partial().parse(req.body);
    const inv = await Invoice.findById(req.params.id).catch(() => null);
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'draft') throw new HttpError(409, 'invalid_state', 'Only a draft can be edited; issued invoices are immutable');
    inv.set(b);
    if (b.lineItems) inv.total = b.lineItems.reduce((s, l) => s + l.quantity * l.unitAmount, 0);
    await inv.save();
    await audit(req, 'invoice.update', inv.id, `Draft ${inv.number} edited`);
    res.json({ data: inv });
  } catch (e) { next(e); }
};

export const postByIdIssue: RequestHandler = async (req, res, next) => {
  try {
    const inv = await Invoice.findById(req.params.id).catch(() => null);
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'draft') throw new HttpError(409, 'invalid_state', 'Only a draft can be issued; issued invoices are immutable');
    inv.status = 'issued';
    inv.issuedAt = new Date();
    inv.dueDate ??= new Date(Date.now() + 14 * 864e5);
    await inv.save();
    await notify({
      to: inv.clientEmail,
      template: 'invoice',
      data: {
        invoice_number: inv.number, issue_date: day(inv.issuedAt), due_date: day(inv.dueDate), invoice_total: money(inv.total, inv.currency),
        currency: inv.currency, balance: money(inv.total, inv.currency), invoice_url: payLink(inv.id) ?? portalLink(`/invoices/${inv.id}`),
      },
      dedupeKey: `invoice-${inv.id}`,
    });
    await pushNotification(inv.clerkUserId, { title: `Invoice ${inv.number} issued`, url: `/portal/invoices/${inv.id}` });
    await audit(req, 'invoice.issue', inv.id, `${inv.number} issued to ${inv.clientName}`);
    res.json({ data: inv });
  } catch (e) { next(e); }
};

// Staff: a link the client can pay from without the portal (share it by WhatsApp, email, text). Never expires.
export const getByIdPayLink: RequestHandler = async (req, res, next) => {
  try {
    const inv = await Invoice.findById(req.params.id).catch(() => null);
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'issued') throw new HttpError(409, 'invalid_state', `Only an issued invoice can be paid; this one is ${inv.status}`);
    const url = payLink(inv.id);
    if (!url) throw new HttpError(503, 'not_configured', 'Online payment is not set up on the server');
    res.json({ data: { url } });
  } catch (e) { next(e); }
};

// ---- client pays ----
export const postByIdCheckout: RequestHandler = async (req, res, next) => {
  try {
    // Only the client who owns the invoice pays it. Staff can read it, but never start a card payment in a client's name.
    if (req.principal!.role !== 'client') throw forbidden('Only the account owner can pay an invoice');
    const inv = await loadVisible(req);
    if (inv.status !== 'issued') throw new HttpError(409, 'invalid_state', `Invoice is ${inv.status}; only an issued invoice can be paid`);
    if (!wipayConfigured) throw new HttpError(503, 'not_configured', 'Online payment is not available yet');
    // The amount is the server-side total. Nothing about price comes from the browser.
    const orderId = toOrderId(inv.number, inv.wipayOrders.length + 1);
    const { url, transactionId } = await createWipayCheckout({ orderId, totalMinor: inv.total, currency: inv.currency, email: inv.clientEmail, name: inv.clientName, invoiceId: inv.id });
    // Remember exactly what we asked WiPay to charge; the return handler checks the response against this, not against the URL.
    inv.wipayOrders.push({ orderId, transactionId, total: inv.total } as never);
    await inv.save();
    res.json({ data: { url } });
  } catch (e) { next(e); }
};

// Staff: a draft or issued invoice that should not be collected (wrong amount, agreement cancelled). Nothing is deleted.
export const postByIdVoid: RequestHandler = async (req, res, next) => {
  try {
    const inv = await Invoice.findById(req.params.id).catch(() => null);
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'draft' && inv.status !== 'issued') throw new HttpError(409, 'invalid_state', `A ${inv.status} invoice cannot be voided`);
    assertNoOpenCheckout(inv, req);
    inv.status = 'void';
    await inv.save();
    if (inv.issuedAt) await pushNotification(inv.clerkUserId, { title: `Invoice ${inv.number} was cancelled`, url: `/portal/invoices/${inv.id}` });
    await audit(req, 'invoice.void', inv.id, `${inv.number} voided`);
    res.json({ data: inv });
  } catch (e) { next(e); }
};

// Admin: the client paid another way (bank transfer, cash). Recorded as a manual payment so it shows in the history.
export const postByIdMarkPaid: RequestHandler = async (req, res, next) => {
  try {
    const inv = await Invoice.findById(req.params.id).catch(() => null);
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'issued') throw new HttpError(409, 'invalid_state', `Only an issued invoice can be marked paid; this one is ${inv.status}`);
    assertNoOpenCheckout(inv, req);
    const fresh = await Payment.updateOne(
      { providerOrderId: `manual-${inv.id}` },
      { $setOnInsert: { invoiceId: inv._id, provider: 'manual', providerOrderId: `manual-${inv.id}`, amount: inv.total, currency: inv.currency, status: 'paid' } },
      { upsert: true },
    );
    if (fresh.upsertedCount) {
      inv.status = 'paid';
      inv.paidAt = new Date();
      await inv.save();
      await notify({
        to: inv.clientEmail, template: 'paid',
        data: { paid_amount: money(inv.total, inv.currency), currency: inv.currency, payment_date: day(new Date()), invoice_number: inv.number },
        dedupeKey: `paid-manual-${inv.id}`,
      });
      await pushNotification(inv.clerkUserId, { title: `Payment received for ${inv.number}`, url: `/portal/invoices/${inv.id}` });
      await audit(req, 'invoice.paid', inv.id, `${inv.number} marked paid (manual payment)`);
    }
    res.json({ data: inv });
  } catch (e) { next(e); }
};

// Staff record a refund after issuing it in the WiPay dashboard (WiPay documents no refund webhook we can rely on).
export const postByIdRefund: RequestHandler = async (req, res, next) => {
  try {
    const inv = await Invoice.findById(req.params.id).catch(() => null);
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'paid') throw new HttpError(409, 'invalid_state', 'Only a paid invoice can be marked refunded');
    const payment = await Payment.findOne({ invoiceId: inv._id, status: 'paid' });
    if (payment) { payment.status = 'refunded'; payment.refundedAmount = payment.amount; await payment.save(); }
    inv.status = 'refunded';
    await inv.save();
    await notify({
      to: inv.clientEmail, template: 'refund',
      data: { refund_amount: money(inv.total, inv.currency), currency: inv.currency, payment_ref: inv.number, event_date: day(new Date()) },
      dedupeKey: `refund-${inv.id}`,
    });
    await audit(req, 'invoice.refund', inv.id, `${inv.number} refunded`);
    res.json({ data: inv });
  } catch (e) { next(e); }
};
