import type { RequestHandler } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import { audit } from '../lib/audit.js';
import { idParam, isStaff } from '../lib/access.js';
import { HttpError, notFound } from '../lib/errors.js';
import { env } from '../config/env.js';
import { isLocalClient, LOCAL_PREFIX } from '../lib/links.js';
import { clerkConfigured } from '../middleware/auth.js';
import { AuditEvent, Client, ClientNote, Contract, CONTRACT_STATUSES, DeviceToken, Expense, Task } from '../models/Admin.js';
import { Meeting, Notification, SupportRequest } from '../models/Desk.js';
import { FileAsset } from '../models/FileAsset.js';
import { Handover } from '../models/Handover.js';
import { Quote } from '../models/Quote.js';
import { DeliveryItem, Project } from '../models/Work.js';
import { cloudinaryConfigured } from '../services/cloudinary.js';
import { toSummary } from '../services/clients.js';
import { NewsletterIssue, Subscriber } from '../models/Subscriber.js';
import { deliverIssue, newsletterEmailReady, sendTest } from '../services/newsletter.js';
import { getUserEmail } from '../services/identity.js';
import { Inquiry } from '../models/Inquiry.js';
import { Invoice } from '../models/Invoice.js';
import { describeUsers, inviteUser } from '../services/identity.js';
import { date, clientBody, noteBody, expenseBody, issueBody, taskBody, expoToken } from '../schemas/admin.js';

/** Handlers for routes/admin.ts (wiring, paths and middleware live there). */

export const me = (req: Request) => req.principal!.clerkUserId;

export const noteId = (req: Request, key = 'noteId') => { const r = z.string().regex(/^[a-f0-9]{24}$/i).safeParse(req.params[key]); if (!r.success) throw notFound(); return r.data; };

/** ?from=&to= as a createdAt/date range. */
export function range(req: Request) {
  const q = z.object({ from: date.optional(), to: date.optional() }).parse(req.query);
  return q.from || q.to ? { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) } : undefined;
}

// ---------- enquiries (from the website contact form) ----------
export const INQ_STATUSES = ['new', 'replied', 'converted', 'archived'] as const;

// ---------- clients ----------
export const localId = (req: Request) => {
  const id = String(req.params.id);
  if (!isLocalClient(id) || !/^[a-f0-9]{24}$/i.test(id.slice(LOCAL_PREFIX.length))) throw notFound('Client');
  return id.slice(LOCAL_PREFIX.length);
};

// ---------- report export (CSV: paid/issued invoices and expenses in a date range) ----------
export const csv = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

export const ymd = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : '');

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
    res.json({ data: await Inquiry.find(filter).select('-notification -acknowledgement').sort({ createdAt: -1 }).limit(200) });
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
    const { status } = z.object({ status: z.enum(INQ_STATUSES) }).parse(req.body);
    const q = await Inquiry.findByIdAndUpdate(idParam(req), { status }, { returnDocument: 'after' }).select('-notification -acknowledgement');
    if (!q) throw notFound('Enquiry');
    await audit(req, 'inquiry.status', q.id, `Enquiry from ${q.name} marked ${status}`);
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
    q.status = 'converted';
    await q.save();
    // While the portal is offline there is nothing to invite them to: they become a client without an account instead.
    let clientId: string | undefined;
    if (!env.PORTAL_ENABLED) {
      const existing = await Client.findOne({ email: q.email, linkedTo: { $exists: false } });
      const c = existing ?? await Client.create({ name: q.name, email: q.email, createdBy: me(req) });
      clientId = `${LOCAL_PREFIX}${c.id}`;
    }
    const invited = env.PORTAL_ENABLED && invite ? await inviteUser(q.email, q.name) : 'skipped';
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

// A client without a portal account: for pitches, or anyone while the portal is offline.
export const postClients: RequestHandler = async (req, res, next) => {
  try {
    const b = clientBody.parse(req.body);
    if (b.email && await Client.exists({ email: b.email.toLowerCase(), linkedTo: { $exists: false } })) throw new HttpError(409, 'duplicate', 'A client with that email already exists');
    const c = await Client.create({ ...b, email: b.email || undefined, createdBy: me(req) });
    await audit(req, 'client.create', `${LOCAL_PREFIX}${c.id}`, `Client ${c.name} added`);
    res.status(201).json({ data: toSummary(c) });
  } catch (e) { next(e); }
};

// One client, with or without a portal account.
export const getClientsById: RequestHandler = async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (isLocalClient(id)) {
      const c = await Client.findById(localId(req));
      if (!c) throw notFound('Client');
      return void res.json({ data: { ...toSummary(c), ...(c.linkedTo ? { linkedTo: c.linkedTo } : {}) } });
    }
    const found = (await describeUsers([id]))[id];
    if (!found) throw notFound('Client');
    res.json({ data: found });
  } catch (e) { next(e); }
};

export const patchClientsById: RequestHandler = async (req, res, next) => {
  try {
    const b = clientBody.partial().parse(req.body);
    const c = await Client.findById(localId(req));
    if (!c) throw notFound('Client');
    for (const [k, v] of Object.entries(b)) if (v !== undefined) c.set(k, v === '' ? undefined : v);
    await c.save();
    await audit(req, 'client.update', `${LOCAL_PREFIX}${c.id}`, `Client ${c.name} edited`);
    res.json({ data: toSummary(c) });
  } catch (e) { next(e); }
};

/** They signed up for the portal: move everything filed under the local id to their account. Runs once. */
export const postClientsByIdLink: RequestHandler = async (req, res, next) => {
  try {
    const { clerkUserId } = z.object({ clerkUserId: z.string().min(1).max(100).refine((v) => !isLocalClient(v), 'Must be a portal account') }).parse(req.body);
    const c = await Client.findById(localId(req));
    if (!c) throw notFound('Client');
    if (c.linkedTo) throw new HttpError(409, 'invalid_state', 'This client is already linked to an account');
    if (!(await describeUsers([clerkUserId]))[clerkUserId]) throw new HttpError(422, 'unknown_account', 'That portal account was not found');
    const from = `${LOCAL_PREFIX}${c.id}`;
    const moved = await Promise.all([
      Project.updateMany({ clerkUserId: from }, { clerkUserId }), Invoice.updateMany({ clerkUserId: from }, { clerkUserId }),
      FileAsset.updateMany({ clerkUserId: from }, { clerkUserId }), DeliveryItem.updateMany({ clerkUserId: from }, { clerkUserId }),
      Handover.updateMany({ clerkUserId: from }, { clerkUserId }), Meeting.updateMany({ clerkUserId: from }, { clerkUserId }),
      SupportRequest.updateMany({ clerkUserId: from }, { clerkUserId }), Quote.updateMany({ clerkUserId: from }, { clerkUserId }),
      Notification.updateMany({ clerkUserId: from }, { clerkUserId }),
      Task.updateMany({ clientId: from }, { clientId: clerkUserId }), ClientNote.updateMany({ clientId: from }, { clientId: clerkUserId }),
      Contract.updateMany({ clientId: from }, { clientId: clerkUserId }),
    ]);
    c.linkedTo = clerkUserId;
    await c.save();
    const records = moved.reduce((n, r) => n + r.modifiedCount, 0);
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
    if (b.remindAt !== undefined) n.set('remindAt', b.remindAt ?? undefined);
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

export const postExpenses: RequestHandler = async (req, res, next) => {
  try {
    const x = await Expense.create({ ...expenseBody.parse(req.body), createdBy: me(req) });
    await audit(req, 'expense.create', x.id, `Expense ${x.vendor ?? x.category} ${(x.amount / 100).toFixed(2)} ${x.currency}`);
    res.status(201).json({ data: x });
  } catch (e) { next(e); }
};

export const patchExpensesById: RequestHandler = async (req, res, next) => {
  try {
    const x = await Expense.findByIdAndUpdate(idParam(req), expenseBody.partial().parse(req.body), { returnDocument: 'after', runValidators: true });
    if (!x) throw notFound('Expense');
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

export const getReportsExportCsv: RequestHandler = async (req, res, next) => {
  try {
    const r = range(req);
    const [invoices, expenses] = await Promise.all([
      Invoice.find({ status: { $in: ['issued', 'paid', 'refunded'] }, ...(r ? { issuedAt: r } : {}) }).sort({ issuedAt: 1 }).limit(5000),
      Expense.find(r ? { date: r } : {}).sort({ date: 1 }).limit(5000),
    ]);
    const rows = [
      ['date', 'type', 'reference', 'party', 'description', 'amount', 'currency', 'status'],
      ...invoices.map((i) => [ymd(i.issuedAt), 'income', i.number, i.clientName, i.lineItems.map((l) => l.description).join('; '), (i.total / 100).toFixed(2), i.currency, i.status]),
      ...expenses.map((x) => [ymd(x.date), 'expense', x.id, x.vendor ?? '', [x.category, x.note].filter(Boolean).join(': '), (-x.amount / 100).toFixed(2), x.currency, 'recorded']),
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

export const getNewsletter: RequestHandler = async (_req, res, next) => {
  try {
    const [subscribers, unsubscribed, recent, issues] = await Promise.all([
      Subscriber.countDocuments({ status: { $ne: 'unsubscribed' } }), Subscriber.countDocuments({ status: 'unsubscribed' }),
      Subscriber.find({ status: { $ne: 'unsubscribed' } }).sort({ createdAt: -1 }).limit(200).select('email createdAt'),
      NewsletterIssue.find().sort({ createdAt: -1 }).limit(50),
    ]);
    res.json({ data: { subscribers, unsubscribed, recent, issues, emailReady: newsletterEmailReady() } });
  } catch (e) { next(e); }
};

export const postNewsletterTest: RequestHandler = async (req, res, next) => {
  try {
    const b = issueBody.parse(req.body);
    const to = await getUserEmail(me(req)) ?? env.EMAIL_REPLY_TO;
    if (!to) throw new HttpError(422, 'no_address', 'We could not find your email address to send the test to');
    const r = await sendTest(to, { ...b, ctaLabel: b.ctaLabel || undefined, ctaUrl: b.ctaUrl || undefined });
    if (!r.ok) throw new HttpError(503, 'email_unavailable', r.error);
    res.json({ data: { sentTo: to } });
  } catch (e) { next(e); }
};

export const postNewsletterSend: RequestHandler = async (req, res, next) => {
  try {
    const b = issueBody.parse(req.body);
    if (!newsletterEmailReady()) throw new HttpError(503, 'email_unavailable', 'Emails are not set up on the server');
    if (await NewsletterIssue.exists({ status: 'sending' })) throw new HttpError(409, 'invalid_state', 'Another issue is still sending');
    const issue = await NewsletterIssue.create({ ...b, ctaLabel: b.ctaLabel || undefined, ctaUrl: b.ctaUrl || undefined, createdBy: me(req) });
    await audit(req, 'newsletter.send', issue.id, `Newsletter "${issue.subject}" sent`);
    void deliverIssue(issue.id); // in the background; the app shows progress from GET /newsletter
    res.status(202).json({ data: issue });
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
    const t = await Task.findById(idParam(req));
    if (!t) throw notFound('Task');
    if (t.timeEntries.some((x) => x.minutes == null)) throw new HttpError(409, 'invalid_state', 'The timer is already running');
    t.timeEntries.push({ startedAt: new Date() });
    await t.save();
    res.json({ data: t });
  } catch (e) { next(e); }
};

export const postTasksByIdTimerStop: RequestHandler = async (req, res, next) => {
  try {
    const t = await Task.findById(idParam(req));
    if (!t) throw notFound('Task');
    const running = t.timeEntries.find((x) => x.minutes == null);
    if (!running) throw new HttpError(409, 'invalid_state', 'The timer is not running');
    running.minutes = Math.max(1, Math.round((Date.now() - new Date(running.startedAt).getTime()) / 60_000));
    t.markModified('timeEntries');
    await t.save();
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
