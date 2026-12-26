import type { RequestHandler } from 'express';
import { z } from 'zod';
import { ymd } from '../lib/dates.js';
import { audit } from '../lib/audit.js';
import { collect, toPage } from '../services/dataExport.js';
import { agree, approve, askFor, LEGAL, progress } from '../services/legal.js';

/** GET /api/legal: the current version, and what this person still has to agree to (null: nothing). Staff are never asked. */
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

/** GET /api/me/export: a copy of what they can see, as a web page they save. */
export const getMyData: RequestHandler = async (req, res, next) => {
  try {
    const sections = await collect(req);
    const email = sections[0]!.items[0]!.find(([k]) => k === 'Email')?.[1];
    await audit(req, 'account.export', req.principal!.clerkUserId, 'Downloaded a copy of their data');
    res.set('Cache-Control', 'no-store').json({ data: { name: `hectyk-data-${ymd(new Date())}.html`, html: toPage(sections, String(email ?? 'Your account')) } });
  } catch (e) { next(e); }
};

export const getStaffLegal: RequestHandler = async (_req, res, next) => {
  try { res.json({ data: await progress() }); } catch (e) { next(e); }
};

/** An admin approves announcing a change: the pop-up starts at once, and the emails go with the next job run (jobs/legalNotices.ts). */
export const postApprove: RequestHandler = async (req, res, next) => {
  try {
    const c = await approve(String(req.params.version), req.principal!.clerkUserId);
    await audit(req, 'legal.approve', c.version, `Approved announcing version ${c.version} of the Terms and Privacy Policy`);
    res.json({ data: await progress() });
  } catch (e) { next(e); }
};
