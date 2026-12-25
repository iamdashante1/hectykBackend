import type { RequestHandler } from 'express';
import { z } from 'zod';
import { audit } from '../lib/audit.js';
import { HttpError, notFound } from '../lib/errors.js';
import { clerkConfigured, forgetRole } from '../middleware/auth.js';
import { findUserByEmail, inviteStaff, listStaff, revokeStaffInvitation, setStaffRole } from '../services/identity.js';
import { isBannedAccount } from '../services/bans.js';
import { hasClientWork, stopBeingClient, stopStaffAlerts } from '../services/staffAccounts.js';

/**
 * Handlers for routes/staff.ts: who has studio access (admin or team) and changing it. Admin only. Roles live in Clerk
 * (publicMetadata.role), the same place the auth middleware reads them from.
 */
const needClerk = () => { if (!clerkConfigured) throw new HttpError(503, 'not_configured', 'Accounts (Clerk) are not configured on the server'); };
const body = z.object({ email: z.string().trim().toLowerCase().email().max(254), role: z.enum(['admin', 'team']).default('admin') });
const roleBody = z.object({ role: z.enum(['admin', 'team']) });
const userId = (v: unknown) => { const r = z.string().regex(/^(user|inv)_[A-Za-z0-9]+$/).safeParse(v); if (!r.success) throw notFound('Person'); return r.data; };

async function adminCount() { return (await listStaff()).filter((s) => s.role === 'admin' && !s.pending).length; }

export const getStaff: RequestHandler = async (req, res, next) => {
  try {
    needClerk();
    const me = req.principal!.clerkUserId;
    const rows = await listStaff();
    rows.sort((a, b) => Number(!!a.pending) - Number(!!b.pending) || (a.role === b.role ? a.email.localeCompare(b.email) : a.role === 'admin' ? -1 : 1));
    res.json({ data: rows.map((r) => ({ ...r, isMe: r.id === me })) });
  } catch (e) { next(e); }
};

// Give someone admin or team access. An existing account gets the role now; anyone else gets an invitation that carries it.
export const postStaff: RequestHandler = async (req, res, next) => {
  try {
    needClerk();
    const b = body.parse(req.body);
    const user = await findUserByEmail(b.email);
    if (!user) {
      const id = await inviteStaff(b.email, b.role);
      await audit(req, 'staff.invite', id, `Invited ${b.email} as ${b.role}`);
      return res.status(201).json({ data: { id, email: b.email, role: b.role, pending: true }, meta: { result: 'invited' } });
    }
    if (user.id === req.principal!.clerkUserId) throw new HttpError(409, 'self', 'You can’t change your own access');
    if (user.role === b.role) throw new HttpError(409, 'unchanged', `${b.email} is already ${b.role === 'admin' ? 'an admin' : 'on the team'}`);
    // Admins and team are never clients, so client work can't come along.
    if (!user.role && await hasClientWork(user.id)) throw new HttpError(409, 'has_client_work', `${b.email} is a client with their own work here, so it can’t be a team account. Use a different email for the team.`);
    if (await isBannedAccount(user.id)) throw new HttpError(409, 'client_banned', `${b.email} is banned. Lift the ban first.`);
    const s = await setStaffRole(user.id, b.role);
    forgetRole(user.id);
    await stopBeingClient(user.id, b.email);
    await audit(req, 'staff.grant', user.id, `${b.email} given ${b.role} access`);
    res.status(201).json({ data: { ...s, role: b.role }, meta: { result: 'granted' } });
  } catch (e) { next(e); }
};

// Switch someone between admin and team.
export const patchStaffById: RequestHandler = async (req, res, next) => {
  try {
    needClerk();
    const id = userId(req.params.id);
    const { role } = roleBody.parse(req.body);
    if (id === req.principal!.clerkUserId) throw new HttpError(409, 'self', 'You can’t change your own access');
    const current = (await listStaff()).find((s) => s.id === id && !s.pending);
    if (!current) throw notFound('Person');
    if (current.role === 'admin' && role !== 'admin' && (await adminCount()) <= 1) throw new HttpError(409, 'last_admin', 'There must always be at least one admin');
    const s = await setStaffRole(id, role);
    forgetRole(id);
    await audit(req, 'staff.role', id, `${current.email} changed to ${role}`);
    res.json({ data: { ...s, role } });
  } catch (e) { next(e); }
};

// Remove someone's studio access (they keep their account, as a client), or cancel a pending invitation.
export const deleteStaffById: RequestHandler = async (req, res, next) => {
  try {
    needClerk();
    const id = userId(req.params.id);
    if (id === req.principal!.clerkUserId) throw new HttpError(409, 'self', 'You can’t remove your own access');
    const current = (await listStaff()).find((s) => s.id === id);
    if (!current) throw notFound('Person');
    if (current.pending) {
      await revokeStaffInvitation(id);
      await audit(req, 'staff.uninvite', id, `Invitation for ${current.email} cancelled`);
    } else {
      if (current.role === 'admin' && (await adminCount()) <= 1) throw new HttpError(409, 'last_admin', 'There must always be at least one admin');
      await setStaffRole(id, null);
      forgetRole(id);
      await stopStaffAlerts(id);
      await audit(req, 'staff.revoke', id, `${current.email}'s ${current.role} access removed`);
    }
    res.status(204).end();
  } catch (e) { next(e); }
};
