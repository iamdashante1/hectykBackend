import { clerkClient, clerkMiddleware, getAuth } from '@clerk/express';
import type { RequestHandler } from 'express';
import { env } from '../config/env.js';
import { forbidden, HttpError, unauthorized } from '../lib/errors.js';
import { Closure } from '../models/Closure.js';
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
  /** A member the owner made a team admin: may invite and remove plain members. Never more than that. */
  teamAdmin?: boolean;
  /** Set only for a member limited to some projects: the projects they may see. Absent means every project. */
  projectIds?: string[];
  /** Set while the person has asked to delete their account and can still keep it. */
  closesAt?: Date;
}
declare module 'express-serve-static-core' {
  interface Request { principal?: Principal }
}

export const clerkConfigured = Boolean(env.CLERK_SECRET_KEY && env.CLERK_PUBLISHABLE_KEY);

/** Verifies the Clerk session on every request. No-op when keys are absent (dev only; protected routes then 401). */
export const authenticate: RequestHandler = clerkConfigured
  ? clerkMiddleware({ publishableKey: env.CLERK_PUBLISHABLE_KEY, secretKey: env.CLERK_SECRET_KEY })
  : (_req, _res, next) => next();

const asRole = (v: unknown): Role => (v === 'admin' || v === 'team' ? v : 'client');

/**
 * Roles read from Clerk when the session token doesn't carry them (the token only includes `metadata` if the Clerk
 * session token is customised to). Kept for a minute so a signed-in person costs at most one Clerk call a minute;
 * the staff routes that change a role clear it at once (forgetRole). Failures aren't cached: the next request retries.
 */
const ROLE_TTL_MS = 60_000;
const roleCache = new Map<string, { role: Role; at: number }>();
export const forgetRole = (clerkUserId: string) => roleCache.delete(clerkUserId);

async function roleFromClerk(clerkUserId: string): Promise<Role> {
  const hit = roleCache.get(clerkUserId);
  if (hit && Date.now() - hit.at < ROLE_TTL_MS) return hit.role;
  const u = await clerkClient.users.getUser(clerkUserId);
  const role = asRole((u.publicMetadata as { role?: unknown } | null)?.role);
  if (roleCache.size > 5000) roleCache.clear();
  roleCache.set(clerkUserId, { role, at: Date.now() });
  return role;
}

function principalFrom(req: Parameters<RequestHandler>[0]): (Principal & { fromClaim: boolean }) | null {
  const auth = getAuth(req);
  if (!auth.userId) return null;
  const metadata = (auth.sessionClaims as { metadata?: { role?: string } } | null)?.metadata;
  return { clerkUserId: auth.userId, role: asRole(metadata?.role), fromClaim: metadata !== undefined };
}

/** The principal with its role: from the signed session claim when present, otherwise from the user's Clerk profile. */
async function resolvePrincipal(req: Parameters<RequestHandler>[0]): Promise<Principal | null> {
  const p = principalFrom(req);
  if (!p) return null;
  const { fromClaim, ...principal } = p;
  if (!fromClaim) {
    try { principal.role = await roleFromClerk(principal.clerkUserId); } catch { /* Clerk unreachable: least privilege */ }
  }
  return principal;
}

/**
 * The lock on an account its owner asked to delete (services/closure.ts). It goes by the date, not by whether the job has run or
 * Clerk has caught up. Until then only /api/me answers: it says when the account closes, and is where they keep it.
 */
async function closing(p: Principal): Promise<{ closed: boolean; closesAt: Date } | null> {
  if (p.role !== 'client') return null;
  const c = await Closure.findOne({ clerkUserId: p.clerkUserId }).select('state closesAt').lean();
  return c && { closed: c.state !== 'scheduled' || c.closesAt.getTime() <= Date.now(), closesAt: c.closesAt };
}

/**
 * Resolves the principal from the verified session. Role comes ONLY from Clerk (publicMetadata.role, set server-side),
 * via the signed session claim or a server-side lookup, never from client input. Default is least-privilege 'client'.
 */
export const requireAuth: RequestHandler = async (req, _res, next) => {
  if (!clerkConfigured) return next(unauthorized());
  try {
    const p = await resolvePrincipal(req);
    if (!p) return next(unauthorized());
    const c = await closing(p);
    if (c?.closed) return next(new HttpError(403, 'account_closed', 'This account has been closed'));
    if (c && req.baseUrl !== '/api/me') return next(new HttpError(403, 'account_closing', 'This account is about to close. Open your portal to keep it.'));
    if (c) p.closesAt = c.closesAt;
    if (p.role === 'client') {
      const m = await Membership.findOne({ memberId: p.clerkUserId }).lean();
      if (m) {
        p.ownerId = m.ownerId; p.orgRole = 'member'; p.canBill = !!m.canBill; p.teamAdmin = m.role === 'admin';
        if (m.role !== 'admin' && m.allProjects === false) p.projectIds = (m.projectIds ?? []).map(String);
      } else p.orgRole = 'owner';
    }
    req.principal = p;
    next();
  } catch (e) { next(e); }
};

/** Team members share an account's work but not its money: invoices are for the owner, members given invoice access, and staff. */
export const canSeeInvoices = (p: Principal | undefined) => p?.orgRole !== 'member' || !!p.canBill;
export const ownerOrStaff: RequestHandler = (req, _res, next) => (canSeeInvoices(req.principal) ? next() : next(forbidden('Invoices are visible to the account owner only')));

/** For public endpoints that behave a little differently for signed-in people (e.g. a quote is linked to the account). */
export const optionalAuth: RequestHandler = async (req, _res, next) => {
  if (clerkConfigured) {
    try {
      const p = await resolvePrincipal(req);
      if (p && !(await closing(p))) req.principal = p; // a closing account is treated like any visitor
    } catch { /* unauthenticated */ }
  }
  next();
};

export const requireRole = (...roles: Role[]): RequestHandler => (req, _res, next) =>
  req.principal && roles.includes(req.principal.role) ? next() : next(forbidden());
