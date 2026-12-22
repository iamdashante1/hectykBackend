import type { Request } from 'express';
import { logger } from '../lib/logger.js';
import { TeamEvent, TEAM_EVENT_KINDS } from '../models/Team.js';
import { describeUsers } from './identity.js';

type Kind = (typeof TEAM_EVENT_KINDS)[number];

/**
 * Records something a person on a client's team did, for Team › Activity. The actor is the signed-in person; staff
 * actions are not recorded here (they have the audit log). Never throws.
 */
export async function teamEvent(req: Request | null, ownerId: string, ev: { kind: Kind; summary: string; projectId?: unknown; url?: string }, actor?: { id?: string; label?: string }) {
  try {
    const p = req?.principal;
    if (p && p.role !== 'client') return;
    const actorId = actor?.id ?? p?.clerkUserId;
    let actorLabel = actor?.label;
    if (!actorLabel && actorId) { const u = (await describeUsers([actorId]))[actorId]; actorLabel = u?.name || u?.email || undefined; }
    await TeamEvent.create({ ownerId, actorId, actorLabel, kind: ev.kind, summary: ev.summary.slice(0, 300), projectId: ev.projectId != null ? String(ev.projectId) : undefined, url: ev.url });
  } catch (e) { logger.error({ source: 'team-event', message: e instanceof Error ? e.message : String(e) }); }
}
