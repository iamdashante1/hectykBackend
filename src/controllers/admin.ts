import type { RequestHandler } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import { audit } from '../lib/audit.js';
import { startOfDay, ymd } from '../lib/dates.js';
import { idParam, isStaff } from '../lib/access.js';
import { HttpError, notFound } from '../lib/errors.js';
import { env } from '../config/env.js';
import { isLocalClient, LOCAL_PREFIX } from '../lib/links.js';
import { clerkConfigured } from '../middleware/auth.js';
import { Ban } from '../models/Ban.js';
import { Closure } from '../models/Closure.js';
import { AuditEvent, Client, ClientNote, Contract, CONTRACT_STATUSES, DeviceToken, Expense, Task } from '../models/Admin.js';
import { cloudinaryConfigured } from '../services/cloudinary.js';
import { toSummary, withGuides } from '../services/clients.js';
import { Inquiry } from '../models/Inquiry.js';
import { Invoice } from '../models/Invoice.js';
import { Membership } from '../models/Team.js';
import { describeUsers, inviteUser } from '../services/identity.js';
import { date, clientBody, leadBody, leadPatch, noteBody, expenseBody, expensePatch, taskBody, expoToken } from '../schemas/admin.js';
import { isBanned, isBannedAccount } from '../services/bans.js';
import { keepOwn } from '../services/orgs.js';
import { refuseStaff } from '../services/staffAccounts.js';
import { Referral } from '../models/Referral.js';
import { recordEngagement } from '../services/offers.js';
import { linkExistingAccount, moveRecords } from '../services/projectClaims.js';

/** Handlers for routes/admin.ts (wiring, paths and middleware live there). */

export const me = (req: Request) => req.principal!.clerkUserId;

export const noteId = (req: Request, key = 'noteId') => { const r = z.string().regex(/^[a-f0-9]{24}$/i).safeParse(req.params[key]); if (!r.success) throw notFound(); return r.data; };

/** ?from=&to= as a createdAt/date range. */
export function range(req: Request) {
  const q = z.object({ from: date.optional(), to: date.optional() }).parse(req.query);
  return q.from || q.to ? { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) } : undefined;
}

// ---------- leads: website enquiries, and people the team added ----------
/** Missing on ones from before the team could add their own. App versions from then only know these, so the plain list is only these. */
const FROM_FORM: Record<string, unknown> = { origin: { $in: ['form', null] } };
const OPEN_LEAD: Record<string, unknown> = { status: { $nin: ['converted', 'archived'] } };
export const INQ_STATUSES = ['new', 'replied', 'converted', 'archived'] as const;

// ---------- clients ----------
export const localId = (req: Request) => {
  const id = String(req.params.id);
  if (!isLocalClient(id) || !/^[a-f0-9]{24}$/i.test(id.slice(LOCAL_PREFIX.length))) throw notFound('Client');
  return id.slice(LOCAL_PREFIX.length);
};

const banOf = async (id: string) => {
  const b = await Ban.findOne({ clerkUserId: id }).select('reason note by createdAt').lean();
  return b ? { ban: { reason: b.reason, note: b.note, since: b.createdAt } } : {};
};

// ---------- report export (CSV: invoices issued or paid, refunds and expenses in a date range) ----------
/** Text a spreadsheet would run as a formula gets a ' in front; plain numbers don't. */
export const csv = (v: unknown) => { let s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

// ---------- contracts (tracked by hand) ----------
export const NEXT_CONTRACT: Record<string, string[]> = { draft: ['sent', 'void'], sent: ['signed', 'void', 'draft'], signed: ['void'], void: [] };

/** Turns explicit nulls into field removals, so a PATCH can clear a due date or a link. */
export const applyNullable = (doc: { set: (k: string, v: unknown) => void }, b: Record<string, unknown>) => {
  for (const [k, v] of Object.entries(b)) if (v !== undefined) doc.set(k, v === null ? undefined : v);
};

export const getInquiries: RequestHandler = async (req, res, next) => {
  try {
    const status = typeof req.query.status === 'string' ? z.enum(INQ_STATUSES).parse(req.query.status) : undefined;
    // Documents from before the workflow existed have no status: they count as new.
    const filter: Record<string, unknown> = status === 'new' ? { $or: [{ status: 'new' }, { status: { $exists: false } }] } : status ? { status } : {};
    res.json({ data: await Inquiry.find(req.query.all === '1' ? filter : { ...filter, ...FROM_FORM }).select('-notification -acknowledgement').sort({ createdAt: -1 }).limit(200) });
  } catch (e) { next(e); }
};

/** To follow up by the end of today, oldest first. */
export const getInquiriesDue: RequestHandler = async (_req, res, next) => {
  try {
    const tomorrow = new Date(startOfDay(new Date()).getTime() + 864e5);
    res.json({ data: await Inquiry.find({ followUpAt: { $lt: tomorrow }, ...OPEN_LEAD }).select('-notification -acknowledgement').sort({ followUpAt: 1 }).limit(100) });
  } catch (e) { next(e); }
};

/** Someone who phoned, wrote on WhatsApp, or was introduced. `?anyway=1` adds them even though they look like someone we have. */
export const postInquiries: RequestHandler = async (req, res, next) => {
  try {
    const b = leadBody.parse(req.body), email = b.email || undefined, phone = b.phone || undefined;
    if (email && await isBanned({ email })) throw new HttpError(409, 'client_banned', 'This person is banned. Lift the ban first.');
    const same = [...(email ? [{ email }] : []), ...(phone ? [{ phone }] : [])];
    if (req.query.anyway !== '1') {
      if (await Inquiry.exists({ $or: same, ...OPEN_LEAD })) throw new HttpError(409, 'duplicate', 'You already have an open lead with that phone or email');
      if (await Client.exists({ $or: same, linkedTo: { $exists: false } })) throw new HttpError(409, 'duplicate', 'A client already has that phone or email');
    }
    const q = await Inquiry.create({ ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== null && v !== '')), createdBy: me(req) });
    // They got in touch, just not through the website, so a running promo is kept for them too (Terms, section 3).
    if (email && b.origin === 'contacted_us') await recordEngagement({ email }, 'enquiry');
    await audit(req, 'inquiry.create', q.id, `Lead ${q.name} added`);
    res.status(201).json({ data: q });
  } catch (e) { next(e); }
};

export const getInquiriesById: RequestHandler = async (req, res, next) => {
  try {
    const q = await Inquiry.findById(idParam(req)).select('-notification -acknowledgement');
    if (!q) throw notFound('Enquiry');
    res.json({ data: q });
  } catch (e) { next(e); }
};

export const patchInquiriesById: RequestHandler = async (req, res, next) => {
  try {
    const b = leadPatch.parse(req.body), { status } = b;
    const q = await Inquiry.findById(idParam(req)).select('-notification -acknowledgement');
    if (!q) throw notFound('Enquiry');
    applyNullable(q, b);
    if (!q.email && !q.phone) throw new HttpError(422, 'no_contact', 'Keep a phone number or an email, so you can reach them');
    if (b.followUpAt !== undefined) q.followedUpAt = undefined; // a new date is a new reminder
    if (status === 'archived' || status === 'converted') q.followUpAt = undefined;
    if (status === 'new' || status === 'replied') q.lostReason = undefined;
    await q.save();
    if (status) await audit(req, 'inquiry.status', q.id, `Enquiry from ${q.name} marked ${status}${b.lostReason ? `: ${b.lostReason}` : ''}`);
    else await audit(req, 'inquiry.update', q.id, b.followUpAt ? `Follow up with ${q.name} on ${ymd(b.followUpAt)}` : `Lead ${q.name} edited`);
    res.json({ data: q });
  } catch (e) { next(e); }
};

export const postInquiriesByIdNotes: RequestHandler = async (req, res, next) => {
  try {
    const { body } = z.object({ body: z.string().trim().min(1).max(2000) }).parse(req.body);
    const q = await Inquiry.findByIdAndUpdate(idParam(req), { $push: { notes: { body, by: me(req), at: new Date() } } }, { returnDocument: 'after' }).select('-notification -acknowledgement');
    if (!q) throw notFound('Enquiry');
    res.status(201).json({ data: q });
  } catch (e) { next(e); }
};

// Converting marks the enquiry won and (optionally) invites the sender to the client portal.
export const postInquiriesByIdConvert: RequestHandler = async (req, res, next) => {
  try {
    const { invite } = z.object({ invite: z.boolean().default(true) }).parse(req.body ?? {});
    const q = await Inquiry.findById(idParam(req)).select('-notification -acknowledgement');
    if (!q) throw notFound('Enquiry');
    if (q.status === 'converted') throw new HttpError(409, 'invalid_state', 'This enquiry is already converted');
    if (q.email) await refuseStaff({ email: q.email });
    // While the portal is offline there is nothing to invite them to: they become a client without an account instead.
    let clientId: string | undefined;
    // Without an email there is nowhere to send an invite either.
    if (!env.PORTAL_ENABLED || !q.email) {
      const existing = q.email ? await Client.findOne({ email: q.email, linkedTo: { $exists: false } }) : null;
      const c = existing ?? await Client.create({ name: q.name, email: q.email, phone: q.phone, company: q.company, createdBy: me(req) });
      clientId = `${LOCAL_PREFIX}${c.id}`;
    }
    const invited = env.PORTAL_ENABLED && invite && q.email ? await inviteUser(q.email, q.name) : 'skipped';
    if (clientId) await Referral.updateOne({ inquiryId: q.id, account: { $exists: false } }, { $set: { account: clientId } }).catch((e) => { if (e.code !== 11000) throw e; });
    q.followUpAt = undefined;
    q.status = 'converted'; // last, so a try that failed can be made again
    await q.save();
    await audit(req, 'inquiry.convert', q.id, `Enquiry from ${q.name} converted${invited === 'sent' ? ', portal invite sent' : clientId ? ', added as a client' : ''}`);
    res.json({ data: q, meta: { invite: invited, clientId } });
  } catch (e) { next(e); }
};

// ---------- what is set up (the app adapts its wording and offers) ----------
export const getConfig: RequestHandler = (_req, res) => {
  res.json({ data: {
    portal: env.PORTAL_ENABLED, storage: cloudinaryConfigured,
    email: !!(env.RESEND_API_KEY && env.EMAIL_FROM), accounts: clerkConfigured,
  } });
};

/** A saved client. If their email already has an account, the two are linked and the account is what comes back. */
const savedClient = async (req: Request, c: Parameters<typeof toSummary>[0]) => {
  const account = await linkExistingAccount(req, c.email);
  return account ? { ...toSummary(c), id: account, local: undefined, linkedTo: account } : toSummary(c);
};

// A client without a portal account: for pitches, or anyone while the portal is offline.
export const postClients: RequestHandler = async (req, res, next) => {
  try {
    const b = clientBody.parse(req.body);
    if (b.email && await Client.exists({ email: b.email.toLowerCase(), linkedTo: { $exists: false } })) throw new HttpError(409, 'duplicate', 'A client with that email already exists');
    const c = await Client.create({ ...b, email: b.email || undefined, createdBy: me(req) });
    await audit(req, 'client.create', `${LOCAL_PREFIX}${c.id}`, `Client ${c.name} added`);
    res.status(201).json({ data: await savedClient(req, c) });
  } catch (e) { next(e); }
};

// One client, with or without a portal account.
export const getClientsById: RequestHandler = async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (isLocalClient(id)) {
      const c = await Client.findById(localId(req));
      if (!c) throw notFound('Client');
      return void res.json({ data: { ...toSummary(c), ...(await banOf(id)), ...(c.linkedTo ? { linkedTo: c.linkedTo } : {}) } });
    }
    const found = (await describeUsers([id]))[id];
    if (!found) throw notFound('Client');
    const closing = await Closure.findOne({ clerkUserId: id }).select('state closesAt').lean();
    // What we wrote down before they had an account still counts, until they fill in their own.
    const before = await Client.findOne({ linkedTo: id }).select('phone company notes').lean();
    res.json({ data: { ...Object.fromEntries((['phone', 'company', 'notes'] as const).filter((k) => before?.[k]).map((k) => [k, before![k]])), ...(await withGuides([found]))[0], ...(await banOf(id)), ...(closing ? { closure: { state: closing.state, closesAt: closing.closesAt } } : {}) } });
  } catch (e) { next(e); }
};

export const patchClientsById: RequestHandler = async (req, res, next) => {
  try {
    const b = clientBody.partial().parse(req.body);
    const c = await Client.findById(localId(req));
    if (!c) throw notFound('Client');
    if (b.email && !c.linkedTo && await Client.exists({ _id: { $ne: c._id }, email: b.email.toLowerCase(), linkedTo: { $exists: false } })) throw new HttpError(409, 'duplicate', 'Another client already has that email');
    for (const [k, v] of Object.entries(b)) if (v !== undefined) c.set(k, v === '' ? undefined : v);
    await c.save();
    await audit(req, 'client.update', `${LOCAL_PREFIX}${c.id}`, `Client ${c.name} edited`);
    res.json({ data: b.email && !c.linkedTo ? await savedClient(req, c) : toSummary(c) });
  } catch (e) { next(e); }
};

/** They signed up for the portal: move everything filed under the local id to their account. Safe to try again for the same account. */
export const postClientsByIdLink: RequestHandler = async (req, res, next) => {
  try {
    const { clerkUserId } = z.object({ clerkUserId: z.string().min(1).max(100).refine((v) => !isLocalClient(v), 'Must be a portal account') }).parse(req.body);
    const c = await Client.findById(localId(req));
    if (!c) throw notFound('Client');
    if (c.linkedTo && c.linkedTo !== clerkUserId) throw new HttpError(409, 'invalid_state', 'This client is already linked to an account');
    if (!(await describeUsers([clerkUserId]))[clerkUserId]) throw new HttpError(422, 'unknown_account', 'That portal account was not found');
    if (await Membership.exists({ memberId: clerkUserId })) await keepOwn(clerkUserId); // in someone's organization too: this work is their own
    const from = `${LOCAL_PREFIX}${c.id}`;
    if (await isBannedAccount(from) || await isBannedAccount(clerkUserId)) throw new HttpError(409, 'client_banned', 'This client is banned. Lift the ban first.');
    // Taking the client first means two people can't each link it to a different account.
    const taken = await Client.updateOne({ _id: c._id, $or: [{ linkedTo: { $exists: false } }, { linkedTo: clerkUserId }] }, { $set: { linkedTo: clerkUserId } });
    if (!taken.matchedCount) throw new HttpError(409, 'invalid_state', 'This client is already linked to an account');
    let records: number;
    try { records = await moveRecords(from, clerkUserId); }
    catch (e) { await Client.updateOne({ _id: c._id }, { $unset: { linkedTo: 1 } }); throw e; } // the next try moves what's left
    await audit(req, 'client.link', clerkUserId, `${c.name} linked to their portal account (${records} records moved)`);
    res.json({ data: { clientId: clerkUserId, records } });
  } catch (e) { next(e); }
};

export const postClientsInvite: RequestHandler = async (req, res, next) => {
  try {
    if (!env.PORTAL_ENABLED) throw new HttpError(409, 'portal_offline', 'The client portal is offline, so there is nothing to invite them to yet. Add them as a client instead.');
    const b = z.object({ email: z.string().trim().email().max(254), name: z.string().trim().max(120).optional() }).parse(req.body);
    const result = await inviteUser(b.email, b.name);
    if (result === 'unavailable') throw new HttpError(503, 'not_configured', 'Inviting clients needs Clerk to be configured');
    await audit(req, 'client.invite', b.email, `Invited ${b.email} to the client portal${result === 'exists' ? ' (already has an account)' : ''}`);
    res.status(result === 'sent' ? 201 : 200).json({ data: { email: b.email, status: result } });
  } catch (e) { next(e); }
};

export const getClientsByClientIdNotes: RequestHandler = async (req, res, next) => {
  try { res.json({ data: await ClientNote.find({ clientId: String(req.params.clientId) }).sort({ createdAt: -1 }).limit(200) }); } catch (e) { next(e); }
};

export const postClientsByClientIdNotes: RequestHandler = async (req, res, next) => {
  try {
    const b = noteBody.parse(req.body);
    const n = await ClientNote.create({ ...b, remindAt: b.remindAt ?? undefined, clientId: String(req.params.clientId), createdBy: me(req) });
    await audit(req, 'client.note', n.clientId, `${b.kind === 'note' ? 'Note' : `Logged ${b.kind}`}${b.remindAt ? ' with reminder' : ''}`);
    res.status(201).json({ data: n });
  } catch (e) { next(e); }
};

export const patchNotesByNoteId: RequestHandler = async (req, res, next) => {
  try {
    const b = noteBody.partial().extend({ done: z.boolean().optional() }).parse(req.body);
    const n = await ClientNote.findById(noteId(req));
    if (!n) throw notFound('Note');
    if (b.kind) n.kind = b.kind;
    if (b.body) n.body = b.body;
    if (b.remindAt !== undefined) n.set({ remindAt: b.remindAt ?? undefined, remindedAt: undefined }); // a new time reminds again
    if (b.done !== undefined) n.set('doneAt', b.done ? new Date() : undefined);
    await n.save();
    res.json({ data: n });
  } catch (e) { next(e); }
};

export const deleteNotesByNoteId: RequestHandler = async (req, res, next) => {
  try {
    const n = await ClientNote.findByIdAndDelete(noteId(req));
    if (!n) throw notFound('Note');
    res.status(204).end();
  } catch (e) { next(e); }
};

/** Open reminders due within the next `days` (default 7), oldest first. Overdue ones are included. */
export const getReminders: RequestHandler = async (req, res, next) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days ?? 7) || 7, 0), 90);
    res.json({ data: await ClientNote.find({ remindAt: { $lte: new Date(Date.now() + days * 864e5) }, doneAt: { $exists: false } }).sort({ remindAt: 1 }).limit(100) });
  } catch (e) { next(e); }
};

export const getExpenses: RequestHandler = async (req, res, next) => {
  try { const r = range(req); res.json({ data: await Expense.find(r ? { date: r } : {}).sort({ date: -1 }).limit(500) }); } catch (e) { next(e); }
};

export const getExpensesById: RequestHandler = async (req, res, next) => {
  try { const x = await Expense.findById(idParam(req)); if (!x) throw notFound('Expense'); res.json({ data: x }); } catch (e) { next(e); }
};

export const postExpenses: RequestHandler = async (req, res, next) => {
  try {
    const x = await Expense.create({ ...Object.fromEntries(Object.entries(expenseBody.parse(req.body)).filter(([, v]) => v !== null)), createdBy: me(req) });
    await audit(req, 'expense.create', x.id, `Expense ${x.vendor ?? x.category} ${(x.amount / 100).toFixed(2)} ${x.currency}`);
    res.status(201).json({ data: x });
  } catch (e) { next(e); }
};

export const patchExpensesById: RequestHandler = async (req, res, next) => {
  try {
    const b = expensePatch.parse(req.body);
    const x = await Expense.findById(idParam(req));
    if (!x) throw notFound('Expense');
    applyNullable(x, b);
    await x.save();
    await audit(req, 'expense.update', x.id, `Expense ${x.vendor ?? x.category} updated`);
    res.json({ data: x });
  } catch (e) { next(e); }
};

export const deleteExpensesById: RequestHandler = async (req, res, next) => {
  try {
    const x = await Expense.findByIdAndDelete(idParam(req));
    if (!x) throw notFound('Expense');
    await audit(req, 'expense.delete', x.id, `Expense ${x.vendor ?? x.category} deleted`);
    res.status(204).end();
  } catch (e) { next(e); }
};

/** When it was sent back. Refunds from before that was recorded: the last time the invoice changed, which was the refund. */
const refundDay = (i: { refundedAt?: Date | null; updatedAt?: Date | null }) => i.refundedAt ?? i.updatedAt ?? null;
const refundedIn = (r: NonNullable<ReturnType<typeof range>>): Record<string, unknown> => ({ status: 'refunded', $or: [{ refundedAt: r }, { refundedAt: { $exists: false }, updatedAt: r }] });

/**
 * The figures on the app's money screens, added up here because its lists stop at the newest few hundred. Revenue is what was
 * paid in the period less what was refunded in it. Only one currency can be added up: the others are named, not counted.
 */
const MAIN_CURRENCY = 'JMD';
const leadsBy = (by: unknown, match: Record<string, unknown>) => Inquiry.aggregate<{ _id: string; count: number; won: number }>([{ $match: match }, { $group: { _id: by, count: { $sum: 1 }, won: { $sum: { $cond: [{ $eq: ['$status', 'converted'] }, 1, 0] } } } }, { $sort: { count: -1, _id: 1 } }]);
export const getReportsSummary: RequestHandler = async (req, res, next) => {
  try {
    const r = range(req), currency = MAIN_CURRENCY;
    const add = async (match: Record<string, unknown>) => {
      const [x] = await Invoice.aggregate<{ total: number; count: number }>([{ $match: { currency, ...match } }, { $group: { _id: null, total: { $sum: '$total' }, count: { $sum: 1 } } }]);
      return { total: x?.total ?? 0, count: x?.count ?? 0 };
    };
    const [received, paid, refunds, receivables, overdue, drafts, byCategory, enquiries, invoiced, spent, leads, partners, months] = await Promise.all([
      add({ status: { $in: ['paid', 'refunded'] }, ...(r ? { paidAt: r } : {}) }),
      add({ status: 'paid', ...(r ? { paidAt: r } : {}) }),
      add(r ? refundedIn(r) : { status: 'refunded' }),
      add({ status: 'issued' }),
      add({ status: 'issued', dueDate: { $lt: startOfDay(new Date()) } }),
      Invoice.countDocuments({ status: 'draft' }),
      Expense.aggregate<{ _id: string; total: number; count: number }>([{ $match: { currency, ...(r ? { date: r } : {}) } }, { $group: { _id: '$category', total: { $sum: '$amount' }, count: { $sum: 1 } } }, { $sort: { total: -1, _id: 1 } }]),
      Inquiry.aggregate<{ _id: string; count: number }>([{ $match: { ...FROM_FORM, ...(r ? { createdAt: r } : {}) } }, { $group: { _id: { $ifNull: ['$source', ''] }, count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }]),
      Invoice.distinct('currency', { status: { $in: ['issued', 'paid', 'refunded'] } }), Expense.distinct('currency'),
      leadsBy({ $ifNull: ['$origin', 'form'] }, r ? { createdAt: r } : {}), leadsBy('$partnerName', { origin: 'partner', ...(r ? { createdAt: r } : {}) }),
      Referral.aggregate<{ total: number; count: number }>([{ $match: { status: 'given', ...(r ? { givenAt: r } : {}) } }, { $group: { _id: null, total: { $sum: '$reward.value' }, count: { $sum: 1 } } }]),
    ]);
    res.json({ data: {
      currency, otherCurrencies: [...new Set([...invoiced, ...spent])].filter((c) => c !== currency).sort(),
      revenue: { total: received.total - refunds.total, count: paid.count }, refunds, receivables, overdue, drafts,
      expenses: byCategory.reduce((s, c) => ({ total: s.total + c.total, count: s.count + c.count }), { total: 0, count: 0 }),
      byCategory: byCategory.map((c) => ({ category: c._id, total: c.total })), enquiries: enquiries.map((e) => ({ source: e._id, count: e.count })),
      leads: leads.map((l) => ({ origin: l._id, count: l.count, won: l.won })), partners: partners.map((l) => ({ name: l._id, count: l.count, won: l.won })), freeMonths: { total: months[0]?.total ?? 0, count: months[0]?.count ?? 0 },
    } });
  } catch (e) { next(e); }
};

export const getReportsExportCsv: RequestHandler = async (req, res, next) => {
  try {
    const r = range(req);
    const inside = (d?: Date | null) => !!d && (!r || ((!r.$gte || d >= r.$gte) && (!r.$lte || d <= r.$lte)));
    const [invoices, expenses] = await Promise.all([
      Invoice.find({ status: { $in: ['issued', 'paid', 'refunded'] }, ...(r ? { $or: [{ issuedAt: r }, { paidAt: r }, refundedIn(r)] } : {}) } as Record<string, unknown>).sort({ issuedAt: 1 }).limit(5000),
      Expense.find(r ? { date: r } : {}).sort({ date: 1 }).limit(5000),
    ]);
    const rows = [
      ['date', 'type', 'reference', 'party', 'description', 'amount', 'currency', 'status', 'paid on'],
      ...invoices.flatMap((i) => {
        const what = [i.number, i.clientName, i.lineItems.map((l) => l.description).join('; ')], back = i.status === 'refunded' ? refundDay(i) : null;
        return [
          ...(inside(i.issuedAt) || inside(i.paidAt) ? [[ymd(i.issuedAt), 'income', ...what, (i.total / 100).toFixed(2), i.currency, i.status, ymd(i.paidAt)]] : []),
          ...(inside(back) ? [[ymd(back), 'refund', ...what, (-i.total / 100).toFixed(2), i.currency, 'refunded', '']] : []),
        ];
      }),
      ...expenses.map((x) => [ymd(x.date), 'expense', x.id, x.vendor ?? '', [x.category, x.note].filter(Boolean).join(': '), (-x.amount / 100).toFixed(2), x.currency, 'recorded', '']),
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="hectyk-report-${ymd(new Date())}.csv"`);
    res.send(rows.map((row) => row.map(csv).join(',')).join('\n') + '\n');
  } catch (e) { next(e); }
};

// ---------- audit log ----------
export const getAudit: RequestHandler = async (req, res, next) => {
  try {
    const q = z.object({ entity: z.string().max(40).optional(), entityId: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }).parse(req.query);
    const filter = { ...(q.entity ? { entity: q.entity } : {}), ...(q.entityId ? { entityId: q.entityId } : {}) };
    res.json({ data: await AuditEvent.find(filter).sort({ createdAt: -1 }).limit(q.limit) });
  } catch (e) { next(e); }
};

export const getContracts: RequestHandler = async (req, res, next) => {
  try {
    const q = z.object({ clientId: z.string().max(100).optional(), status: z.enum(CONTRACT_STATUSES).optional() }).parse(req.query);
    res.json({ data: await Contract.find({ ...(q.clientId ? { clientId: q.clientId } : {}), ...(q.status ? { status: q.status } : {}) }).sort({ createdAt: -1 }).limit(200) });
  } catch (e) { next(e); }
};

export const getContractsById: RequestHandler = async (req, res, next) => {
  try { const c = await Contract.findById(idParam(req)); if (!c) throw notFound('Contract'); res.json({ data: c }); } catch (e) { next(e); }
};

export const postContracts: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ clientId: z.string().min(1).max(100), title: z.string().trim().min(1).max(200), projectId: z.string().max(40).optional(), fileId: z.string().max(40).optional() }).parse(req.body);
    const c = await Contract.create(b);
    await audit(req, 'contract.create', c.id, `Contract "${c.title}" drafted`);
    res.status(201).json({ data: c });
  } catch (e) { next(e); }
};

export const patchContractsById: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ title: z.string().trim().min(1).max(200).optional(), projectId: z.string().max(40).optional(), fileId: z.string().max(40).optional(), status: z.enum(CONTRACT_STATUSES).optional() }).parse(req.body);
    const c = await Contract.findById(idParam(req));
    if (!c) throw notFound('Contract');
    // Once it has gone to the client, the document and title are fixed: void it and draft a new one to change them.
    if (c.status !== 'draft' && ((b.fileId !== undefined && b.fileId !== c.fileId) || (b.title && b.title !== c.title)))
      throw new HttpError(409, 'contract_locked', `A ${c.status} contract can’t be edited. Void it and draft a new one.`);
    if (b.status && b.status !== c.status) {
      if (!NEXT_CONTRACT[c.status].includes(b.status)) throw new HttpError(409, 'invalid_state', `A ${c.status} contract cannot become ${b.status}`);
      // Marking signed by hand is for paper contracts, and only an admin may record it.
      if (b.status === 'signed' && req.principal!.role !== 'admin') throw new HttpError(403, 'forbidden', 'Only an admin can mark a contract signed');
      if (b.status === 'sent') c.sentAt = new Date();
      if (b.status === 'signed') c.signedAt = new Date();
      // Leaving "sent" any other way than signing online kills the signing link.
      if (c.status === 'sent') { c.signTokenHash = undefined; c.signTokenExpiresAt = undefined; }
      c.status = b.status;
    }
    if (b.title) c.title = b.title;
    if (b.projectId !== undefined) c.projectId = b.projectId;
    if (b.fileId !== undefined) c.fileId = b.fileId;
    await c.save();
    await audit(req, 'contract.update', c.id, b.status ? `Contract "${c.title}" marked ${b.status}` : `Contract "${c.title}" edited`);
    res.json({ data: c });
  } catch (e) { next(e); }
};

export const getTasks: RequestHandler = async (req, res, next) => {
  try {
    const q = z.object({ projectId: z.string().max(40).optional(), clientId: z.string().max(100).optional(), open: z.enum(['1', '0']).optional() }).parse(req.query);
    const filter = { ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.clientId ? { clientId: q.clientId } : {}), ...(q.open === '1' ? { doneAt: { $exists: false } } : q.open === '0' ? { doneAt: { $exists: true } } : {}) };
    res.json({ data: await Task.find(filter).sort({ doneAt: 1, dueAt: 1, createdAt: -1 }).limit(300) });
  } catch (e) { next(e); }
};

export const getTasksById: RequestHandler = async (req, res, next) => {
  try { const t = await Task.findById(idParam(req)); if (!t) throw notFound('Task'); res.json({ data: t }); } catch (e) { next(e); }
};

export const postTasks: RequestHandler = async (req, res, next) => {
  try {
    const b = taskBody.parse(req.body);
    const t = new Task({ title: b.title, createdBy: me(req) });
    applyNullable(t, { ...b, title: undefined });
    await t.save();
    await audit(req, 'task.create', t.id, `Task "${t.title}" added`);
    res.status(201).json({ data: t });
  } catch (e) { next(e); }
};

export const patchTasksById: RequestHandler = async (req, res, next) => {
  try {
    const b = taskBody.partial().extend({ done: z.boolean().optional() }).parse(req.body);
    const t = await Task.findById(idParam(req));
    if (!t) throw notFound('Task');
    const { done, ...rest } = b;
    applyNullable(t, rest);
    if (done !== undefined) t.set('doneAt', done ? new Date() : undefined);
    await t.save();
    if (done !== undefined) await audit(req, 'task.done', t.id, `Task "${t.title}" ${done ? 'completed' : 'reopened'}`);
    res.json({ data: t });
  } catch (e) { next(e); }
};

export const deleteTasksById: RequestHandler = async (req, res, next) => {
  try {
    const t = await Task.findByIdAndDelete(idParam(req));
    if (!t) throw notFound('Task');
    await audit(req, 'task.delete', t.id, `Task "${t.title}" deleted`);
    res.status(204).end();
  } catch (e) { next(e); }
};

export const postTasksByIdTimerStart: RequestHandler = async (req, res, next) => {
  try {
    const _id = idParam(req);
    // One step, so two taps can't start it twice.
    const t = await Task.findOneAndUpdate({ _id, timeEntries: { $not: { $elemMatch: { minutes: null } } } }, { $push: { timeEntries: { startedAt: new Date() } } }, { returnDocument: 'after' });
    if (!t) throw (await Task.exists({ _id })) ? new HttpError(409, 'invalid_state', 'The timer is already running') : notFound('Task');
    res.json({ data: t });
  } catch (e) { next(e); }
};

export const postTasksByIdTimerStop: RequestHandler = async (req, res, next) => {
  try {
    const _id = idParam(req), was = await Task.findById(_id);
    if (!was) throw notFound('Task');
    const running = was.timeEntries.find((x) => x.minutes == null);
    const t = running && await Task.findOneAndUpdate(
      { _id, timeEntries: { $elemMatch: { startedAt: running.startedAt, minutes: null } } },
      { $set: { 'timeEntries.$.minutes': Math.max(1, Math.round((Date.now() - new Date(running.startedAt).getTime()) / 60_000)) } }, { returnDocument: 'after' },
    );
    if (!t) throw new HttpError(409, 'invalid_state', 'The timer is not running');
    res.json({ data: t });
  } catch (e) { next(e); }
};

export const postDevices: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ token: expoToken, platform: z.enum(['ios', 'android']) }).parse(req.body);
    // A token belongs to whoever registered it last (a phone that changes hands moves with its new owner).
    const d = await DeviceToken.findOneAndUpdate({ token: b.token }, { $set: { ...b, clerkUserId: me(req), staff: isStaff(req) } }, { upsert: true, returnDocument: 'after' });
    res.status(201).json({ data: { token: d.token, staff: d.staff } });
  } catch (e) { next(e); }
};

export const deleteDevicesByToken: RequestHandler = async (req, res, next) => {
  try {
    await DeviceToken.deleteOne({ token: String(req.params.token), clerkUserId: me(req) });
    res.status(204).end();
  } catch (e) { next(e); }
};
