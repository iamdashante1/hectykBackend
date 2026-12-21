import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { pino } from 'pino';

/**
 * One structured JSON logger for the API. Credentials are redacted wherever they might appear in a logged object.
 * Silent under tests; LOG_LEVEL overrides the default (info).
 */
export const logger = pino({
  level: process.env.VITEST ? 'silent' : (process.env.LOG_LEVEL || 'info'),
  base: { service: 'hectyk-api' },
  redact: { paths: ['authorization', 'cookie', 'headers.authorization', 'headers.cookie', '*.authorization', 'password', 'token', 'hash', 'apiKey'], censor: '[redacted]' },
});

declare module 'express-serve-static-core' { interface Request { id?: string } }

const ID = /^[a-zA-Z0-9_-]{8,64}$/;

/**
 * Gives every request an id (a caller's X-Request-Id if it looks sane, else a new one), echoes it in the response and
 * logs one line per request. Logs the path WITHOUT the query string: signed links (such as newsletter unsubscribe) carry tokens there.
 */
export const requestLog: RequestHandler = (req, res, next) => {
  const given = req.header('x-request-id');
  req.id = given && ID.test(given) ? given : randomUUID();
  res.setHeader('X-Request-Id', req.id);
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const line = { reqId: req.id, method: req.method, path: req.path, status: res.statusCode, ms: Math.round(ms), user: req.principal?.clerkUserId };
    if (res.statusCode >= 500) logger.error(line, 'request failed');
    else if (req.path !== '/health') logger.info(line, 'request');
  });
  next();
};
