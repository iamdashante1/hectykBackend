import express, { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { getIssuePage } from '../controllers/newsletter.js';
import { getPublicFlags } from '../controllers/flags.js';
import { getOffers } from '../controllers/offers.js';
import * as c from '../controllers/public.js';
import { getMeetingCalendar } from '../controllers/desk.js';
import * as signing from '../controllers/signing.js';
import * as proposals from '../controllers/proposals.js';
import * as approvals from '../controllers/approvals.js';
import { whenOn } from '../services/flags.js';

// Unauthenticated write endpoints get a much tighter limit than the global one.
const formLimit = rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'rate_limited', message: 'Too many requests. Please try again later.' } } });
// Unsubscribe. GET shows a confirmation button (link scanners in mail systems open links, so GET never changes
// anything); POST unsubscribes, from that button or from the mail client's one-click unsubscribe (RFC 8058).
const unsubLimit = rateLimit({ windowMs: 60_000, limit: process.env.VITEST ? 1000 : 30, standardHeaders: true, legacyHeaders: false });

export const publicRouter = Router();
publicRouter.get('/flags', getPublicFlags); // which features are on (services/flags.ts)
publicRouter.get('/offers', getOffers); // promos running and to come (services/offers.ts)
publicRouter.post('/inquiries', formLimit, whenOn('enquiries'), c.postInquiries);
publicRouter.post('/newsletter', formLimit, whenOn('newsletter-signup'), c.postNewsletter);
publicRouter.get('/newsletter/issues/:id', unsubLimit, getIssuePage);
publicRouter.get('/newsletter/unsubscribe', unsubLimit, c.getNewsletterUnsubscribe);
publicRouter.post('/newsletter/unsubscribe', unsubLimit, express.urlencoded({ extended: false, limit: '2kb' }), c.postNewsletterUnsubscribe);
// Contract signing by link (controllers/signing.ts). GET only shows the page (mail scanners open links); POST signs.
const signLimit = rateLimit({ windowMs: 60_000, limit: process.env.VITEST ? 1000 : 20, standardHeaders: true, legacyHeaders: false });
publicRouter.get('/sign/:token', signLimit, signing.getSign);
publicRouter.post('/sign/:token', signLimit, express.urlencoded({ extended: false, limit: '4kb' }), signing.postSign);
// Proposal review by link (controllers/proposals.ts): GET shows it, POST accepts it; the PDF links need no account.
publicRouter.get('/proposal/:token', signLimit, proposals.getProposalPage);
publicRouter.post('/proposal/:token', signLimit, express.urlencoded({ extended: false, limit: '4kb' }), proposals.postProposalAccept);
publicRouter.get('/proposal/:token/pdf', signLimit, proposals.getProposalPdf);
publicRouter.get('/proposal-pdf/:id/:n', signLimit, proposals.getSignedPdf);
// Reviews for clients without an account: GET shows it, POST answers it. A long note needs more room than a name.
const reviewForm = express.urlencoded({ extended: false, limit: '32kb' });
publicRouter.get('/review/:token', signLimit, approvals.getReviewPage);
publicRouter.post('/review/:token/approve', signLimit, reviewForm, approvals.postReviewApprove);
publicRouter.post('/review/:token/changes', signLimit, reviewForm, approvals.postReviewChanges);
publicRouter.get('/meeting-calendar/:id', signLimit, getMeetingCalendar); // "Add to calendar" in emails and the portal
publicRouter.post('/client-errors', rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false }), c.postClientErrors);
