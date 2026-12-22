import type { Request } from 'express';
import { AuditEvent } from '../models/Admin.js';
import { logger } from './logger.js';

/**
 * Records who changed what. Called after a staff mutation succeeds. Never throws: a failed audit write must not undo
 * or fail the action it describes (it is logged instead).
 */
export async function audit(req: Request, action: string, entityId: unknown, summary: string, actorId?: string) {
  try {
    // `actorId` names someone without an account, e.g. "client:alex@example.com" when a client signs through a link.
    await AuditEvent.create({ actorId: actorId ?? req.principal?.clerkUserId ?? 'system', action, entity: action.split('.')[0], entityId: String(entityId), summary: summary.slice(0, 300) });
  } catch (e) {
    logger.error({ source: 'audit', action, message: e instanceof Error ? e.message : String(e) });
  }
}
