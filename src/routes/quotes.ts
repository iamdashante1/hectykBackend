import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { optionalAuth, requireAuth, requireRole } from '../middleware/auth.js';
import * as c from '../controllers/quotes.js';

// 10 per 15 minutes in production; the test suite submits more quotes than that from one address.
const formLimit = rateLimit({ windowMs: 15 * 60_000, limit: process.env.VITEST ? 1000 : 10, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'rate_limited', message: 'Too many requests. Please try again later.' } } });

export const quotesRouter = Router();
quotesRouter.post('/', formLimit, optionalAuth, c.postQuotes);
quotesRouter.get('/', requireAuth, c.getQuotes);
quotesRouter.get('/:id', requireAuth, c.getById);
quotesRouter.patch('/:id/status', requireAuth, requireRole('admin', 'team'), c.patchByIdStatus);
quotesRouter.post('/:id/convert', requireAuth, requireRole('admin', 'team'), c.postByIdConvert);

// What the public site serves: add-ons and tier prices straight from the catalogue.
export const catalogRouter = Router();
catalogRouter.get('/', c.getCatalog);
