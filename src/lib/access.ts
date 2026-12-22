import type { Request } from 'express';
import { z } from 'zod';
import { HttpError } from './errors.js';

export const isStaff = (req: Request) => req.principal?.role === 'admin' || req.principal?.role === 'team';

/**
 * Whose records a request may read. A client always gets their own id from the verified session; only staff
 * may name another client, and only via ?clientId=. A client-supplied id is ignored, never trusted.
 */
export function scopeUserId(req: Request): string {
  const asked = typeof req.query.clientId === 'string' ? req.query.clientId : undefined;
  return isStaff(req) && asked ? asked : ownerOf(req);
}

/** The account whose data this person works with: their own, or the owner's account if they are a team member. */
export const ownerOf = (req: Request): string => req.principal!.ownerId ?? req.principal!.clerkUserId;

/**
 * Projects this person is limited to, or null when they see all of the account's projects (staff, owners, team admins,
 * and members the owner left on "All projects").
 */
export const limitedProjects = (req: Request): string[] | null => (isStaff(req) ? null : req.principal?.projectIds ?? null);

/** Whether this person may see a project (and what hangs off it). Account-level items (no project) are for unlimited people. */
export function canSeeProject(req: Request, projectId: unknown): boolean {
  const only = limitedProjects(req);
  return !only || (projectId != null && only.includes(String(projectId)));
}

/** Mongo ids arrive as strings in URLs; reject junk with a 404 instead of letting the driver throw. */
export const objectId = z.string().regex(/^[a-f0-9]{24}$/i);
export function idParam(req: Request): string {
  const r = objectId.safeParse(req.params.id);
  if (!r.success) throw new HttpError(404, 'not_found', 'Resource not found');
  return r.data;
}
