import type { RequestHandler } from 'express';
import { idParam } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { notFound } from '../lib/errors.js';
import { EmailLog } from '../models/EmailLog.js';
import { Project } from '../models/Work.js';
import { directEmailSchema, projectEmailSchema, senderSchema } from '../schemas/projectEmails.js';
import { canResend } from '../services/resend.js';
import { projectMailKey, sendProjectEmail } from '../services/projectEmails.js';

/** Which of the hand-sent emails this project's client was sent, newest first. */
export const getProjectEmails: RequestHandler = async (req, res, next) => {
  try {
    const id = idParam(req), prefix = projectMailKey(id);
    // Team members' own copies have ":<their id>" after the key; the client's is the one that counts here.
    const rows = await EmailLog.find({ dedupeKey: { $regex: `^${prefix}[a-z0-9-]+$` }, status: 'accepted' }).sort({ updatedAt: -1 }).limit(100).lean();
    res.json({ data: rows.map((r) => ({ id: String(r._id), template: r.template, to: r.to, sentAt: r.updatedAt, canResend: canResend(r) })) });
  } catch (e) { next(e); }
};

export const postProjectEmail: RequestHandler = async (req, res, next) => {
  try {
    const { sender: from, ...words } = (req.body ?? {}) as Record<string, unknown>;
    const sender = senderSchema.parse(from), b = projectEmailSchema.parse(words);
    const p = await Project.findById(idParam(req));
    if (!p) throw notFound('Project');
    const r = await sendProjectEmail(p, b, undefined, sender);
    await audit(req, 'project.email', p.id, `"${b.template}" email for ${p.name} ${r.status === 'accepted' ? 'sent' : 'not sent: the client turned these off'}`);
    res.status(201).json({ data: r });
  } catch (e) { next(e); }
};

/** The same emails from anywhere in the app: to a client or to someone typed in, at the address staff chose. */
export const postDirectEmail: RequestHandler = async (req, res, next) => {
  try {
    const b = directEmailSchema.parse(req.body);
    const p = b.projectId ? await Project.findById(b.projectId) : { id: '', name: b.projectName ?? '', clerkUserId: b.clientId ?? '', status: '', milestones: [] };
    if (!p) throw notFound('Project');
    const r = await sendProjectEmail(p, b.mail, { to: b.to, name: b.name, liveUrl: b.liveUrl }, b.sender);
    await audit(req, 'project.email', p.id || b.clientId || b.to, `"${b.mail.template}" email to ${b.to} ${r.status === 'accepted' ? 'sent' : 'not sent: they turned these off'}`);
    res.status(201).json({ data: r });
  } catch (e) { next(e); }
};
