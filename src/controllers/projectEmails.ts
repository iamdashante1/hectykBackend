import type { RequestHandler } from 'express';
import { idParam } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { notFound } from '../lib/errors.js';
import { EmailLog } from '../models/EmailLog.js';
import { Project } from '../models/Work.js';
import { projectEmailSchema } from '../schemas/projectEmails.js';
import { projectMailKey, sendProjectEmail } from '../services/projectEmails.js';

/** Which of the hand-sent emails this project's client was sent, newest first. */
export const getProjectEmails: RequestHandler = async (req, res, next) => {
  try {
    const id = idParam(req), prefix = projectMailKey(id);
    // Team members' own copies have ":<their id>" after the key; the client's is the one that counts here.
    const rows = await EmailLog.find({ dedupeKey: { $regex: `^${prefix}[a-z0-9-]+$` }, status: 'accepted' }).sort({ updatedAt: -1 }).limit(100).lean();
    res.json({ data: rows.map((r) => ({ template: r.template, to: r.to, sentAt: r.updatedAt })) });
  } catch (e) { next(e); }
};

export const postProjectEmail: RequestHandler = async (req, res, next) => {
  try {
    const b = projectEmailSchema.parse(req.body);
    const p = await Project.findById(idParam(req));
    if (!p) throw notFound('Project');
    const r = await sendProjectEmail(p, b);
    await audit(req, 'project.email', p.id, `"${b.template}" email for ${p.name} ${r.status === 'accepted' ? 'sent' : 'not sent: the client turned these off'}`);
    res.status(201).json({ data: r });
  } catch (e) { next(e); }
};
