import type { RequestHandler } from 'express';
import { z } from 'zod';
import { audit } from '../lib/audit.js';
import { HttpError, notFound } from '../lib/errors.js';
import { isLocalClient, isOrgId, portalLink } from '../lib/links.js';
import { Ban } from '../models/Ban.js';
import { Membership } from '../models/Team.js';
import { addressesOf, ban, lift } from '../services/bans.js';
import { contactEmail, describeLocalClients } from '../services/clients.js';
import { blockers } from '../services/closure.js';
import { describeUsers } from '../services/identity.js';
import { notify } from '../services/notify.js';
import { accountsOf } from '../services/orgs.js';
import { refuseStaff } from '../services/staffAccounts.js';

/** Handlers for banning a client (routes/admin.ts). The rules are in services/bans.ts. */
const banBody = z.object({ reason: z.string().trim().max(500).default(''), note: z.string().trim().max(2000).default('') }).strict();

async function person(id: string) {
  const who = (isLocalClient(id) ? await describeLocalClients([id]) : await describeUsers([id]))[id];
  if (!who) throw notFound('Client');
  return { ...who, email: who.email || (await contactEmail(id)) || '' };
}

/** What is open with them, and who else it would lock out, to read before deciding. */
export const getBan: RequestHandler = async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const [b, open, team, on] = await Promise.all([Ban.findOne({ clerkUserId: id }).lean(), blockers(id), accountsOf(id).then((ids) => Membership.countDocuments({ ownerId: { $in: ids } })), Membership.exists({ memberId: id })]);
    res.json({ data: { ban: b && { reason: b.reason, note: b.note, since: b.createdAt }, open: open.filter((o) => o.kind !== 'team'), team, member: !!on } });
  } catch (e) { next(e); }
};

export const putBan: RequestHandler = async (req, res, next) => {
  try {
    const b = banBody.parse(req.body), id = String(req.params.id);
    if (id === req.principal!.clerkUserId) throw new HttpError(409, 'self', 'You can’t ban yourself');
    const who = await person(id);
    await refuseStaff({ id, email: who.email }, 'They’re on the Hectyk team. Remove their staff access first.');
    const made = await ban(id, isOrgId(id) ? [] : await addressesOf(id, who.email), req.principal!.clerkUserId, b);
    const name = who.name || who.email || 'Client';
    await audit(req, made.isNew ? 'account.ban' : 'account.ban.edit', id, made.isNew ? `${name} banned${b.reason ? `: ${b.reason}` : ''}` : `${name}: ban wording changed`);
    // Once per ban. Lifting and banning again is a new one, with its own email.
    const email = made.isNew && who.email ? (await notify({ to: who.email, template: 'account-suspended', dedupeKey: `account-suspended-${made.ban!.id}`, data: { reason_note: b.reason, dashboard_url: portalLink() } })).status : undefined;
    res.status(made.isNew ? 201 : 200).json({ data: { reason: made.ban!.reason, note: made.ban!.note, since: made.ban!.createdAt, ...(email ? { email } : {}) } });
  } catch (e) { next(e); }
};

export const deleteBan: RequestHandler = async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const was = await Ban.findOne({ clerkUserId: id }).select('_id').lean();
    if (!was || !(await lift(id))) return void res.json({ data: { lifted: false } }); // someone else just did
    const who = await person(id).catch(() => null);
    await audit(req, 'account.unban', id, `${who?.name || who?.email || 'Client'}: ban lifted`);
    const email = who?.email ? (await notify({ to: who.email, template: 'account-restored', dedupeKey: `account-restored-${String(was._id)}`, data: { dashboard_url: portalLink() } })).status : undefined;
    res.json({ data: { lifted: true, ...(email ? { email } : {}) } });
  } catch (e) { next(e); }
};
