import { clerkMiddleware, getAuth } from '@clerk/express';
import type { RequestHandler } from 'express';
import { env } from '../config/env.js';
import { forbidden, unauthorized } from '../lib/errors.js';
import { Membership } from '../models/Team.js';

export type Role = 'client' | 'team' | 'admin';

export interface Principal {
  clerkUserId: string;
  role: Role;
  /** Set for a team member: the account owner whose data they share. */
  ownerId?: string;
  orgRole?: 'owner' | 'member';
  /** A member the owner has given invoice access. */
  canBill?: boolean;
}
declare module 'express-serve-static-core' {
  interface Request { principal?: Principal }
}

export const clerkConfigured = Boolean(env.CLERK_SECRET_KEY && env.CLERK_PUBLISHABLE_KEY);

/** Verifies the Clerk session on every request. No-op when keys are absent (dev only; protected routes then 401). */
export const authenticate: RequestHandler = clerkConfigured
  ? clerkMiddleware({ publishableKey: env.CLERK_PUBLISHABLE_KEY, secretKey: env.CLERK_SECRET_KEY })
  : (_req, _res, next) => next();

function principalFrom(req: Parameters<RequestHandler>[0]): Principal | null {
  const auth = getAuth(req);
  if (!auth.userId) return null;
  const claimed = (auth.sessionClaims as { metadata?: { role?: string } } | null)?.metadata?.role;
  const role: Role = claimed === 'admin' || claimed === 'team' ? claimed : 'client';
  return { clerkUserId: auth.userId, role };
}

/**
 * Resolves the principal from the verified session. Role comes ONLY from Clerk-signed session claims
 * (publicMetadata.role set server-side), never from client input. Default is least-privilege 'client'.
 */
export const requireAuth: RequestHandler = async (req, _res, next) => {
  if (!clerkConfigured) return next(unauthorized());
  const p = principalFrom(req);
  if (!p) return next(unauthorized());
  try {
    if (p.role === 'client') {
      const m = await Membership.findOne({ memberId: p.clerkUserId }).lean();
      if (m) { p.ownerId = m.ownerId; p.orgRole = 'member'; p.canBill = !!m.canBill; } else p.orgRole = 'owner';
    }
    req.principal = p;
    next();
  } catch (e) { next(e); }
};

/** Team members share an account's work but not its money: invoices are for the owner, members given invoice access, and staff. */
export const canSeeInvoices = (p: Principal | undefined) => p?.orgRole !== 'member' || !!p.canBill;
export const ownerOrStaff: RequestHandler = (req, _res, next) => (canSeeInvoices(req.principal) ? next() : next(forbidden('Invoices are visible to the account owner only')));

/** For public endpoints that behave a little differently for signed-in people (e.g. a quote is linked to the account). */
export const optionalAuth: RequestHandler = (req, _res, next) => {
  if (clerkConfigured) { try { req.principal = principalFrom(req) ?? undefined; } catch { /* unauthenticated */ } }
  next();
};

export const requireRole = (...roles: Role[]): RequestHandler => (req, _res, next) =>
  req.principal && roles.includes(req.principal.role) ? next() : next(forbidden());
