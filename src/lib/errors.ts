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

export const notFoundHandler: RequestHandler = (_req, _res, next) => next(notFound('Route'));

// Consistent envelope: { error: { code, message, details? } }. Never leaks stack traces or driver errors.
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof ZodError)
    return void res.status(422).json({ error: { code: 'validation_failed', message: 'Invalid request', details: err.flatten() } });
  if (err instanceof HttpError)
    return void res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  logger.error({ reqId: req.id, path: req.path, method: req.method, message: err?.message, stack: env.NODE_ENV === 'production' ? undefined : err?.stack });
  res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong' } });
};
