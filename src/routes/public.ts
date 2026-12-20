import express, { Router } from 'express';
import rateLimit from 'express-rate-limit';
import * as c from '../controllers/public.js';

// Unauthenticated write endpoints get a much tighter limit than the global one.
const formLimit = rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'rate_limited', message: 'Too many requests. Please try again later.' } } });
// Unsubscribe. GET shows a confirmation button (link scanners in mail systems open links, so GET never changes
// anything); POST unsubscribes, from that button or from the mail client's one-click unsubscribe (RFC 8058).
const unsubLimit = rateLimit({ windowMs: 60_000, limit: process.env.VITEST ? 1000 : 30, standardHeaders: true, legacyHeaders: false });

export const publicRouter = Router();
publicRouter.post('/inquiries', formLimit, c.postInquiries);
publicRouter.post('/newsletter', formLimit, c.postNewsletter);
publicRouter.get('/newsletter/unsubscribe', unsubLimit, c.getNewsletterUnsubscribe);
publicRouter.post('/newsletter/unsubscribe', unsubLimit, express.urlencoded({ extended: false, limit: '2kb' }), c.postNewsletterUnsubscribe);
publicRouter.post('/client-errors', rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false }), c.postClientErrors);
