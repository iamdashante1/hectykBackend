import { env } from '../config/env.js';

/** A client-facing link: into the portal when it's live, otherwise the public website (never a dead portal page). */
export const portalLink = (path = '') => (env.PORTAL_ENABLED ? `${env.APP_URL}/portal${path}` : env.APP_URL);

/** Clients without a portal account have ids like "local_<mongo id>"; they're stored in our own Client collection. */
export const LOCAL_PREFIX = 'local_';
export const isLocalClient = (id?: string | null) => !!id?.startsWith(LOCAL_PREFIX);
