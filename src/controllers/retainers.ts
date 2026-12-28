import type { RequestHandler } from 'express';
import { idParam } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { HttpError, notFound } from '../lib/errors.js';
import { day, money, notify, sentOrThrow } from '../services/notify.js';
import { Invoice } from '../models/Invoice.js';
import { Retainer, nextRun, period } from '../models/Retainer.js';
import { Referral } from '../models/Referral.js';
import { planLine } from '../services/referrals.js';
import { retainerCreate, retainerPatch, retainerQuery } from '../schemas/retainers.js';

/** Staff manage retainers (monthly billing). The job jobs/retainerInvoices.ts drafts the invoices. */

export const getRetainers: RequestHandler = async (req, res, next) => {
  try {
    const q = retainerQuery.parse(req.query);
    res.json({ data: await Retainer.find({ ...(q.clientId ? { clientId: q.clientId } : {}), ...(q.status ? { status: q.status } : {}) }).sort({ status: 1, createdAt: -1 }).limit(200) });
  } catch (e) { next(e); }
};

/** One retainer with the invoices it has drafted, newest first. */
export const getRetainerById: RequestHandler = async (req, res, next) => {
  try {
    const r = await Retainer.findById(idParam(req));
    if (!r) throw notFound('Monthly plan');
    const invoices = await Invoice.find({ retainerId: r.id }).sort({ period: -1 }).limit(36).select('number status total currency period dueDate issuedAt paidAt');
    res.json({ data: { ...r.toJSON(), invoices } });
  } catch (e) { next(e); }
};

export const postRetainer: RequestHandler = async (req, res, next) => {
  try {
    const b = retainerCreate.parse(req.body);
    const r = await Retainer.create({ ...b, nextRunAt: b.status === 'active' ? nextRun(b.dayOfMonth, new Date()) : undefined });
    await audit(req, 'retainer.create', r.id, `Monthly plan "${r.title}" for ${r.clientName} (${b.status})`);
    res.status(201).json({ data: r });
  } catch (e) { next(e); }
};

/** Edits apply to invoices drafted from now on; ones already drafted are edited like any draft invoice. */
export const patchRetainer: RequestHandler = async (req, res, next) => {
  try {
    const b = retainerPatch.parse(req.body);
    const r = await Retainer.findById(idParam(req));
    if (!r) throw notFound('Monthly plan');
    if (r.status === 'ended') throw new HttpError(409, 'invalid_state', 'A plan that has ended can’t change. Make a new one.');
    for (const k of ['clientName', 'clientEmail', 'title', 'dueDays'] as const) if (b[k] !== undefined) r.set(k, b[k]);
    // App versions that don't send which line is the plan keep the mark on a line that still says the same.
    if (b.lines) r.set('lines', b.lines.map((l) => (l.plan === undefined && r.lines.some((x) => x.plan && x.description === l.description) ? { ...l, plan: true } : l)));
    const dayChanged = b.dayOfMonth !== undefined && b.dayOfMonth !== r.dayOfMonth;
    if (b.dayOfMonth !== undefined) r.dayOfMonth = b.dayOfMonth;
    const before = r.status, planned = r.nextRunAt;
    if (b.status && b.status !== r.status) {
      r.status = b.status;
      if (b.status === 'ended') r.endedAt = new Date();
    }
    // Next run: from now, never in a month already billed. Cleared whenever it isn't active.
    if (r.status === 'active' && (before !== 'active' || dayChanged)) r.nextRunAt = nextRun(r.dayOfMonth, new Date(), r.lastPeriod);
    // Moved to a day that has passed already: the month that was still to be billed is drafted now, not skipped.
    if (r.status === 'active' && before === 'active' && dayChanged && planned && period(planned) < period(r.nextRunAt!)) r.nextRunAt = nextRun(r.dayOfMonth, new Date(`${period(planned)}-01T00:00:00Z`));
    if (r.status !== 'active') r.nextRunAt = undefined;
    await r.save();
    const what = b.status && b.status !== before ? { active: 'switched on', paused: 'paused', ended: 'ended' }[b.status] : 'edited';
    await audit(req, 'retainer.update', r.id, `Monthly plan "${r.title}" ${what}`);
    res.json({ data: r });
  } catch (e) { next(e); }
};

/** Tells the client their plan renews soon. Staff send it, like the invoices: billing never writes to a client by itself. Once a month. */
export const postRetainerRenewalNotice: RequestHandler = async (req, res, next) => {
  try {
    const r = await Retainer.findById(idParam(req));
    if (!r) throw notFound('Monthly plan');
    if (r.status !== 'active' || !r.nextRunAt) throw new HttpError(409, 'invalid_state', 'Only a plan that is on renews');
    const free = (await Referral.exists({ referrer: r.clientId, status: 'earned' })) ? planLine(r.lines) : -1; // the coming month is their free one
    const sent = sentOrThrow(await notify({
      to: r.clientEmail, recipientId: r.clientId, template: 'renewal', dedupeKey: `renewal-${r.id}-${period(r.nextRunAt)}`,
      data: { plan_name: r.title, renewal_date: day(r.nextRunAt), plan_amount: money(r.lines.reduce((s, l, i) => s + (i === free ? 0 : l.quantity * l.unitAmount), 0), r.currency) },
    }));
    await audit(req, 'retainer.notice', r.id, `Renewal notice for "${r.title}" sent to ${r.clientName}`);
    res.status(201).json({ data: sent });
  } catch (e) { next(e); }
};
