import type { RequestHandler } from 'express';
import type { Request } from 'express';
import { dayIsOver } from '../lib/dates.js';
import { HttpError, forbidden, notFound } from '../lib/errors.js';
import { ownerOf, scopeUserId } from '../lib/access.js';
import { Invoice, Payment } from '../models/Invoice.js';
import { Retainer } from '../models/Retainer.js';
import { formatRef, nextSeq } from '../models/Counter.js';
import { audit } from '../lib/audit.js';
import { portalLink } from '../lib/links.js';
import { getTemplate } from '../email/templates.js';
import { giveBack } from '../services/referrals.js';
import { pushNotification } from '../services/push.js';
import { emailTeam, pushToTeam } from '../services/teamNotify.js';
import { day, money, notify } from '../services/notify.js';
import { keepPayment, sendReceipt, UNDO_MINUTES, undoableSince } from '../services/payments.js';
import { payTo } from './paymentDetails.js';
import { createSchema } from '../schemas/invoices.js';

/** Handlers for routes/invoices.ts (wiring, paths and middleware live there). */
export const nextNumber = async () => formatRef('HX', await nextSeq('invoice'));

/** Loads an invoice the caller may see. A client's "not yours" is the same 404 as "does not exist", so ids can't be probed. */
export async function loadVisible(req: Request) {
  const inv = await Invoice.findById(req.params.id).catch(() => null);
  const staff = req.principal!.role !== 'client';
  if (!inv || (!staff && (inv.clerkUserId !== ownerOf(req) || inv.status === 'draft' || (req.principal!.ban && inv.status !== 'issued')))) throw notFound('Invoice'); // banned: only what they owe
  return inv;
}

// The owner id always comes from the verified session, never from the request.
export const getInvoices: RequestHandler = async (req, res, next) => {
  try {
    // Staff without ?clientId= see every client's invoices, drafts included; everyone else only their own issued ones.
    const all = req.principal!.role !== 'client' && typeof req.query.clientId !== 'string';
    const filter: Record<string, unknown> = all ? (typeof req.query.status === 'string' ? { status: req.query.status } : {}) : { clerkUserId: scopeUserId(req), ...(req.principal!.role === 'client' ? { status: req.principal!.ban ? 'issued' : { $ne: 'draft' } } : {}) };
    res.json({ data: await Invoice.find(filter).sort({ createdAt: -1 }).limit(200) });
  } catch (e) { next(e); }
};

/** The client's own monthly plans, for their Invoices page. One we haven't switched on yet is still our draft. Staff use /api/staff/retainers. */
export const getPlans: RequestHandler = async (req, res, next) => {
  try {
    if (req.principal!.role !== 'client') throw forbidden('This is the client’s side');
    const plans = await Retainer.find({ clientId: ownerOf(req), $or: [{ status: 'active' }, { status: 'paused', lastPeriod: { $exists: true } }] }).sort({ createdAt: 1 }).limit(20);
    res.json({ data: plans.map((p) => ({
      _id: p.id, title: p.title, status: p.status, currency: p.currency, monthlyTotal: p.lines.reduce((s, l) => s + l.quantity * l.unitAmount, 0), nextInvoiceAt: p.nextRunAt ?? undefined,
      lines: p.lines.map((l) => ({ description: l.description, quantity: l.quantity, unitAmount: l.unitAmount })),
    })) });
  } catch (e) { next(e); }
};

export const getById: RequestHandler = async (req, res, next) => {
  try {
    const inv = await loadVisible(req);
    // Where to pay, for a client opening an invoice they owe. Nowhere else: not in the list, not once it's paid.
    const owed = req.principal!.role === 'client' && inv.status === 'issued';
    if (owed) res.set('Cache-Control', 'no-store');
    res.json({ data: owed ? { ...inv.toObject(), payTo: await payTo() } : inv });
  } catch (e) { next(e); }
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
    const b = createSchema.omit({ clerkUserId: true }).extend({ dueDate: createSchema.shape.dueDate.nullable() }).partial().parse(req.body);
    const inv = await Invoice.findById(req.params.id).catch(() => null);
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'draft') throw new HttpError(409, 'invalid_state', 'Only a draft can be edited; issued invoices are immutable');
    // They've been told this month is free (services/referrals.ts).
    const free = inv.referralId && inv.lineItems.find((l) => !l.unitAmount && l.description.includes('free month'));
    if (b.lineItems && free && !b.lineItems.some((l) => !l.unitAmount && l.description === free.description)) throw new HttpError(409, 'free_month', 'This invoice carries a free month, so keep that line at J$0. To take it off, cancel the invoice: the free month then goes on the next one.');
    inv.set({ ...b, ...(b.dueDate === null ? { dueDate: undefined } : {}) }); // null clears it: 14 days from when it's issued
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
    if (inv.dueDate && dayIsOver(inv.dueDate)) throw new HttpError(422, 'due_date_passed', 'The due date on this draft has passed. Edit the draft and pick a new one first');
    inv.status = 'issued';
    inv.issuedAt = new Date();
    inv.dueDate ??= new Date(Date.now() + 14 * 864e5);
    await inv.save();
    await notify({
      to: inv.clientEmail,
      template: 'invoice',
      data: {
        invoice_number: inv.number, issue_date: day(inv.issuedAt), due_date: day(inv.dueDate), invoice_total: money(inv.total, inv.currency),
        currency: inv.currency, balance: money(inv.total, inv.currency), invoice_url: portalLink(`/invoices/${inv.id}`, inv.clerkUserId),
      },
      dedupeKey: `invoice-${inv.id}`,
    });
    await emailTeam({ ownerId: inv.clerkUserId, template: 'invoice', billing: true, alreadySent: [inv.clientEmail], dedupeKey: `invoice-${inv.id}`, data: {
      invoice_number: inv.number, issue_date: day(inv.issuedAt), due_date: day(inv.dueDate), invoice_total: money(inv.total, inv.currency),
      currency: inv.currency, balance: money(inv.total, inv.currency), invoice_url: portalLink(`/invoices/${inv.id}`, inv.clerkUserId),
    } });
    const issued = { title: `Invoice ${inv.number} issued`, url: `/portal/invoices/${inv.id}` };
    await pushNotification(inv.clerkUserId, issued);
    await pushToTeam(inv.clerkUserId, issued, undefined, { billing: true });
    await audit(req, 'invoice.issue', inv.id, `${inv.number} issued to ${inv.clientName}`);
    res.json({ data: inv });
  } catch (e) { next(e); }
};

// Staff: a draft or issued invoice that should not be collected (wrong amount, agreement cancelled). Nothing is deleted.
export const postByIdVoid: RequestHandler = async (req, res, next) => {
  try {
    const inv = await Invoice.findById(req.params.id).catch(() => null);
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'draft' && inv.status !== 'issued') throw new HttpError(409, 'invalid_state', `A ${inv.status} invoice cannot be voided`);
    inv.status = 'void';
    await inv.save();
    if (inv.referralId) await giveBack(inv.referralId); // the free month it carried goes on the next one
    if (inv.issuedAt) {
      const note = { title: `Invoice ${inv.number} was cancelled`, url: `/portal/invoices/${inv.id}` };
      await pushNotification(inv.clerkUserId, note);
      await pushToTeam(inv.clerkUserId, note, undefined, { billing: true });
      // They were emailed the invoice, so they're told not to pay it. The design reaches this server once it has been approved.
      if (getTemplate('invoice-void')) {
        const data = { invoice_number: inv.number, invoice_amount: money(inv.total, inv.currency), currency: inv.currency, invoice_url: portalLink(`/invoices/${inv.id}`, inv.clerkUserId) }, dedupeKey = `void-${inv.id}`;
        await notify({ to: inv.clientEmail, template: 'invoice-void', data, dedupeKey });
        await emailTeam({ ownerId: inv.clerkUserId, template: 'invoice-void', data, dedupeKey, billing: true, alreadySent: [inv.clientEmail] });
      }
    }
    await audit(req, 'invoice.void', inv.id, `${inv.number} voided`);
    res.json({ data: inv });
  } catch (e) { next(e); }
};

// Admin: the client's bank transfer has arrived. Recorded as a manual payment so it shows in the history.
export const postByIdMarkPaid: RequestHandler = async (req, res, next) => {
  try {
    const inv = await Invoice.findById(req.params.id).catch(() => null);
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'issued') throw new HttpError(409, 'invalid_state', `Only an issued invoice can be marked paid; this one is ${inv.status}`);
    await keepPayment(inv);
    // Two taps count once, and a try that was cut off after the payment can be finished. The receipt goes out when it can no longer be undone.
    const done = await Invoice.findOneAndUpdate({ _id: inv._id, status: 'issued' }, { $set: { status: 'paid', paidAt: new Date(), receiptDue: new Date(Date.now() + UNDO_MINUTES * 60_000) }, $inc: { __v: 1 } }, { returnDocument: 'after' });
    const end = done ?? await Invoice.findById(inv._id);
    if (end?.status === 'void') {
      // Cancelled at the same moment: there is no payment to keep.
      await Payment.deleteOne({ providerOrderId: `manual-${inv.id}` });
      throw new HttpError(409, 'invalid_state', 'This invoice was cancelled a moment ago, so it can’t be marked paid');
    }
    if (done) {
      await keepPayment(done); // an undo at the same moment may have taken it away
      await audit(req, 'invoice.paid', inv.id, `${inv.number} marked paid (manual payment)`);
    }
    res.json({ data: end });
  } catch (e) { next(e); }
};

/** Admin: marked paid by mistake, noticed within ten minutes. It is unpaid again, and the client never hears about it. */
export const postByIdUndoPaid: RequestHandler = async (req, res, next) => {
  try {
    const inv = await Invoice.findById(req.params.id).catch(() => null);
    if (!inv) throw notFound('Invoice');
    // By the clock, so it can't overlap with the job that sends the receipt: that one starts where this one stops.
    const done = await Invoice.findOneAndUpdate({ _id: inv._id, status: 'paid', receiptDue: { $exists: true }, paidAt: { $gt: undoableSince() } }, { $set: { status: 'issued' }, $unset: { paidAt: 1, receiptDue: 1 }, $inc: { __v: 1 } }, { returnDocument: 'after' });
    if (!done) throw new HttpError(409, 'invalid_state', inv.status === 'paid' ? `A payment can only be undone in the first ${UNDO_MINUTES} minutes. If you sent the money back, record a refund.` : `This invoice is ${inv.status}, so there is no payment to undo`);
    await Payment.deleteOne({ providerOrderId: `manual-${inv.id}` });
    const again = await Invoice.findOne({ _id: inv._id, status: 'paid' });
    if (again) await keepPayment(again); // marked paid once more at the same moment
    await audit(req, 'invoice.unpaid', inv.id, `${inv.number}: payment undone`);
    res.json({ data: done });
  } catch (e) { next(e); }
};

// Admin records a refund after sending it back to the client by bank transfer. This does not move any money.
export const postByIdRefund: RequestHandler = async (req, res, next) => {
  try {
    let inv = await Invoice.findById(req.params.id).catch(() => null);
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'paid') throw new HttpError(409, 'invalid_state', 'Only a paid invoice can be marked refunded');
    if (inv.receiptDue && inv.paidAt && inv.paidAt > undoableSince()) throw new HttpError(409, 'invalid_state', 'This was marked paid a moment ago. If that was a mistake, undo the payment instead.');
    if (inv.receiptDue) { await sendReceipt(inv); inv = (await Invoice.findById(inv._id))!; } // the receipt first, then the refund
    inv.status = 'refunded';
    inv.refundedAt = new Date();
    await inv.save();
    const payment = await Payment.findOne({ invoiceId: inv._id, status: 'paid' });
    if (payment) { payment.status = 'refunded'; payment.refundedAmount = payment.amount; await payment.save(); }
    const refund = { refund_amount: money(inv.total, inv.currency), currency: inv.currency, payment_ref: inv.number, event_date: day(new Date()) };
    await notify({ to: inv.clientEmail, template: 'refund', data: refund, dedupeKey: `refund-${inv.id}` });
    await emailTeam({ ownerId: inv.clerkUserId, template: 'refund', data: refund, dedupeKey: `refund-${inv.id}`, billing: true, alreadySent: [inv.clientEmail] });
    const note = { title: `Invoice ${inv.number} was refunded`, url: `/portal/invoices/${inv.id}` };
    await pushNotification(inv.clerkUserId, note);
    await pushToTeam(inv.clerkUserId, note, undefined, { billing: true });
    await audit(req, 'invoice.refund', inv.id, `${inv.number} refunded`);
    res.json({ data: inv });
  } catch (e) { next(e); }
};
