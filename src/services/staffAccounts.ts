import type { Request, RequestHandler } from 'express';
import { clerkClient } from '@clerk/express';
import { Closure } from '../models/Closure.js';
import { isStaff } from '../lib/access.js';
import { HttpError } from '../lib/errors.js';
import { isLocalClient } from '../lib/links.js';
import { clerkConfigured } from '../middleware/auth.js';
import { Contract, DeviceToken } from '../models/Admin.js';
import { Invoice } from '../models/Invoice.js';
import { Quote } from '../models/Quote.js';
import { Retainer } from '../models/Retainer.js';
import { Subscriber } from '../models/Subscriber.js';
import { Invitation, Membership } from '../models/Team.js';
import { Project } from '../models/Work.js';
import { accountsOf, personOf } from './orgs.js';

/**
 * Admin and team accounts are never clients: no projects, invoices or proposals, no client teams, no client newsletter.
 * Roles live in Clerk (publicMetadata.role), so that is where these checks look.
 */
export const isStaffRole = (meta: unknown) => { const r = (meta as { role?: unknown } | null)?.role; return r === 'admin' || r === 'team'; };

async function isStaffAccount(who: { id?: string; email?: string }): Promise<boolean> {
  if (!clerkConfigured) return false;
  try {
    if (who.id && !isLocalClient(who.id) && isStaffRole((await clerkClient.users.getUser(await personOf(who.id))).publicMetadata)) return true;
    if (who.email) return (await clerkClient.users.getUserList({ emailAddress: [who.email.toLowerCase()], limit: 1 })).data.some((u) => isStaffRole(u.publicMetadata));
  } catch { /* Clerk unreachable, or no such account: billing a real client shouldn't stop for that */ }
  return false;
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
export async function refuseStaff(who: { id?: unknown; email?: unknown }, message = 'That account is on the Hectyk team, so it can’t be a client. Use a different one.') {
  if (await isStaffAccount({ id: text(who.id), email: text(who.email) })) throw new HttpError(409, 'staff_account', message);
}

/** In front of staff routes that give a client something: refuses when the body names an admin or team account. */
export const notForStaff: RequestHandler = async (req, _res, next) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    await refuseStaff({ id: b.clerkUserId ?? b.clientId, email: (b.contact as { email?: unknown } | undefined)?.email ?? (b.clerkUserId || b.clientId ? undefined : b.email) });
    next();
  } catch (e) { next(e); }
};

/** In front of routes a client uses for their own account. */
export const clientsOnly: RequestHandler = (req: Request, _res, next) =>
  next(isStaff(req) ? new HttpError(403, 'staff_account', 'This is for client accounts. Team accounts work in the Hectyk app.') : undefined);

/** Whether an account has client records, or people on its team. Those have to stay with a client. */
export async function hasClientWork(id: string): Promise<boolean> {
  const mine = { $in: await accountsOf(id) }; // any organization they started too
  const found = await Promise.all([
    Project.exists({ clerkUserId: mine }), Invoice.exists({ clerkUserId: mine }), Quote.exists({ $or: [{ clerkUserId: mine }, { clientId: mine }] }),
    Retainer.exists({ clientId: mine }), Contract.exists({ clientId: mine }), Membership.exists({ ownerId: mine }),
  ]);
  return found.some(Boolean);
}

/** Studio access ended: their phones stop getting the team's alerts. Safe to run again. */
export const stopStaffAlerts = (id: string) => DeviceToken.deleteMany({ clerkUserId: id, staff: true });

/** An account became admin or team: takes it out of client teams, invitations and the newsletter. Safe to run again. */
export async function stopBeingClient(id: string, email?: string) {
  await Promise.all([
    Closure.deleteOne({ clerkUserId: id, state: 'scheduled' }), // a staff login isn't deleted by what they asked for as a client
    Membership.deleteMany({ memberId: id }), Invitation.deleteMany({ $or: [{ ownerId: { $in: await accountsOf(id) } }, ...(email ? [{ email: email.toLowerCase() }] : [])] }),
    Subscriber.deleteMany({ $or: [{ clerkUserId: id }, ...(email ? [{ email: email.toLowerCase() }] : [])] }),
  ]);
}
