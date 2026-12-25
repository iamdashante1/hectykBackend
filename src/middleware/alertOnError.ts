import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { HttpError, isBadId } from '../lib/errors.js';
import { errorKind, reportProblem, safePath } from '../services/problems.js';

/** Unexpected errors alert staff. Refusals we wrote ourselves (HttpError), bad input and broken requests (4xx) don't. */
export const alertOnError: ErrorRequestHandler = (err, req, _res, next) => {
  const status = Number(err?.status);
  if (!(err instanceof HttpError) && !(err instanceof ZodError) && !isBadId(err) && !(status >= 400 && status < 500)) void reportProblem('API', `${errorKind(err?.name)} on ${req.method} ${safePath(req.path)}`);
  next(err);
};
