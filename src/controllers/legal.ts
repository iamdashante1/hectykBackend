import type { RequestHandler } from 'express';
import { z } from 'zod';
import { ymd } from '../lib/dates.js';
import { audit } from '../lib/audit.js';
import { collect, toPage } from '../services/dataExport.js';
import { RECORD_METHODS } from '../models/Agreement.js';
import { agree, approve, askFor, LEGAL, progress, recordFor, signedOutInstead, standings, textOf } from '../services/legal.js';

/** GET /api/legal: the current version, and what this person still has to agree to (null: nothing). Staff are asked in the app instead (getMine). */
export const getLegal: RequestHandler = async (req, res, next) => {
  try {
    const p = req.principal!;
    res.json({ data: { version: LEGAL.version, ask: p.role === 'client' ? await askFor(p.clerkUserId) : null } });
  } catch (e) { next(e); }
};

const agreeSchema = z.object({ version: z.string().max(20), how: z.enum(['sign-up', 'portal']) });
export const postAgree: RequestHandler = async (req, res, next) => {
  try {
    const b = agreeSchema.parse(req.body);
    await agree({ clerkUserId: req.principal!.clerkUserId, ip: req.ip ?? '', userAgent: String(req.get('user-agent') ?? '') }, b.version, b.how);
    res.json({ data: { version: LEGAL.version, ask: null } });
  } catch (e) { next(e); }
};

/** POST /api/legal/sign-out: they chose Sign out on the pop-up instead of agreeing. The portal sends it just before the session ends. */
export const postSignedOut: RequestHandler = async (req, res, next) => {
  try {
    const { version } = z.object({ version: z.string().max(20) }).parse(req.body);
    await signedOutInstead(req.principal!.clerkUserId, version);
    res.status(204).end();
  } catch (e) { next(e); }
};

/** GET /api/me/export: a copy of what they can see, as a web page they save. */
export const getMyData: RequestHandler = async (req, res, next) => {
  try {
    const sections = await collect(req);
    const email = sections[0]!.items[0]!.find(([k]) => k === 'Email')?.[1];
    await audit(req, 'account.export', req.principal!.clerkUserId, 'Downloaded a copy of their data');
    res.set('Cache-Control', 'no-store').json({ data: { name: `hectyk-data-${ymd(new Date())}.html`, html: toPage(sections, String(email ?? 'Your account')) } });
  } catch (e) { next(e); }
};

// ---- our own team, in the app: each person for themselves ----
/** GET /api/staff/legal/mine: what this team member still has to agree to, with the wording to read. */
export const getMine: RequestHandler = async (req, res, next) => {
  try {
    const ask = await askFor(req.principal!.clerkUserId);
    res.json({ data: { version: LEGAL.version, ask, ...(ask ? { text: textOf(LEGAL.version) } : {}) } });
  } catch (e) { next(e); }
};
export const postMine: RequestHandler = async (req, res, next) => {
  try {
    const { version } = z.object({ version: z.string().max(20) }).parse(req.body);
    await agree({ clerkUserId: req.principal!.clerkUserId, ip: req.ip ?? '', userAgent: String(req.get('user-agent') ?? '') }, version, 'app');
    res.json({ data: { version: LEGAL.version, ask: null } });
  } catch (e) { next(e); }
};

const recordSchema = z.object({
  version: z.string().max(20), method: z.enum(RECORD_METHODS), date: z.iso.date('Pick the day they agreed.'),
  note: z.string().trim().min(3, 'Say where the proof is, so anyone can find it.').max(500, 'Keep the note under 500 characters.'),
}).strict();
/** POST /api/staff/legal/people/:id/record: an admin writes down that a client agreed another way. */
export const postRecord: RequestHandler = async (req, res, next) => {
  try {
    const id = String(req.params.id), b = recordSchema.parse(req.body);
    const c = await recordFor(id, req.principal!.clerkUserId, b);
    await audit(req, 'legal.record', id, `Recorded that ${c.name || c.email} agreed to version ${b.version} of the Terms and Privacy Policy (${b.method}, ${b.date})`);
    res.status(201).json({ data: await standings() });
  } catch (e) { next(e); }
};

export const getStaffLegal: RequestHandler = async (_req, res, next) => {
  try { res.json({ data: await progress() }); } catch (e) { next(e); }
};

/** GET /api/staff/legal/people: which version each client and team member agreed to, and who signed out instead. */
export const getStaffLegalPeople: RequestHandler = async (_req, res, next) => {
  try { res.json({ data: await standings() }); } catch (e) { next(e); }
};
/** GET /api/staff/legal/texts/:version: that version word for word. */
export const getStaffLegalText: RequestHandler = (req, res, next) => {
  try { res.json({ data: textOf(String(req.params.version)) }); } catch (e) { next(e); }
};

/** GET /api/legal/versions/:version: the same, for anyone. Every version was public. */
export const getText: RequestHandler = (req, res, next) => {
  try { res.set('Cache-Control', 'public, max-age=3600').json({ data: textOf(String(req.params.version)) }); } catch (e) { next(e); }
};

/** An admin approves announcing a change: the pop-up starts at once, and the emails go with the next job run (jobs/legalNotices.ts). */
export const postApprove: RequestHandler = async (req, res, next) => {
  try {
    const c = await approve(String(req.params.version), req.principal!.clerkUserId);
    await audit(req, 'legal.approve', c.version, `Approved announcing version ${c.version} of the Terms and Privacy Policy`);
    res.json({ data: await progress() });
  } catch (e) { next(e); }
};
