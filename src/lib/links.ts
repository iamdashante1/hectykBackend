import { env } from '../config/env.js';

/** A client-facing link: into the portal when it's live, otherwise the public website (never a dead portal page). */
export const portalLink = (path = '', account?: string | null) => {
  if (!env.PORTAL_ENABLED) return env.APP_URL;
  // Someone can be in several organizations, so a link about one says which. The portal checks they belong to it.
  if (!account || isLocalClient(account)) return `${env.APP_URL}/portal${path}`;
  const [before, hash] = path.split('#');
  return `${env.APP_URL}/portal${before}${before!.includes('?') ? '&' : '?'}org=${encodeURIComponent(account)}${hash ? `#${hash}` : ''}`;
};

/** Clients without a portal account have ids like "local_<mongo id>"; they're stored in our own Client collection. */
export const LOCAL_PREFIX = 'local_';
export const isLocalClient = (id?: string | null) => !!id?.startsWith(LOCAL_PREFIX);

/**
 * Records are filed under an account id. A client's first organization uses their own Clerk id; any other one they start has an
 * id like "org_<24 hex>" and its owner's Clerk id is on the Organization record (services/orgs.ts).
 */
export const ORG_PREFIX = 'org_';
export const isOrgId = (id?: string | null) => !!id?.startsWith(ORG_PREFIX);
