import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { env } from '../config/env.js';
import { logger } from './logger.js';

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}
export const notFound = (what = 'Resource') => new HttpError(404, 'not_found', `${what} not found`);
export const forbidden = (message = 'You do not have access to this resource') => new HttpError(403, 'forbidden', message);
export const unauthorized = () => new HttpError(401, 'unauthenticated', 'Authentication required');

/** The database was asked for something that isn't an id at all, so nothing can have it. */
export const isBadId = (e: unknown) => (e as { name?: string; kind?: string } | null)?.name === 'CastError' && (e as { kind?: string }).kind === 'ObjectId';

export const notFoundHandler: RequestHandler = (_req, _res, next) => next(notFound('Route'));

// Consistent envelope: { error: { code, message, details? } }. Never leaks stack traces or driver errors.
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof ZodError)
    return void res.status(422).json({ error: { code: 'validation_failed', message: 'Invalid request', details: err.flatten() } });
  if (err instanceof HttpError)
    return void res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  // Refused before our code ran: broken JSON, a body that's too large.
  const status = err instanceof URIError ? 400 : err?.expose === true ? Number(err.status) : 0; // `expose`: Express made it, not a service we called
  if (status >= 400 && status < 500) return void res.status(status).json({ error: { code: status === 413 ? 'too_large' : 'bad_request', message: status === 413 ? 'That is too large to send' : 'The request could not be read' } });
  // Someone else changed it between our reading and saving it.
  if (err?.name === 'VersionError') return void res.status(409).json({ error: { code: 'changed', message: 'This was changed a moment ago. Refresh and try again.' } });
  if (isBadId(err)) return void res.status(404).json({ error: { code: 'not_found', message: 'Resource not found' } });
  logger.error({ reqId: req.id, path: req.path, method: req.method, message: err?.message, stack: env.NODE_ENV === 'production' ? undefined : err?.stack });
  res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong' } });
};
