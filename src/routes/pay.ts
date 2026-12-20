import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import * as c from '../controllers/pay.js';

/**
 * Public pay links: GET /api/pay/:invoiceId?t=<signature>. Staff share these (and invoice emails carry them) while the
 * client portal is offline. Opening one starts a fresh WiPay card checkout for the server-side total and redirects there;
 * the existing return handler marks the invoice paid. The signature means nobody can pay-link an invoice by guessing ids.
 */
export const payRouter = Router();
payRouter.use(rateLimit({ windowMs: 60_000, limit: process.env.VITEST ? 1000 : 20, standardHeaders: true, legacyHeaders: false }));
payRouter.get('/:id', c.getById);
