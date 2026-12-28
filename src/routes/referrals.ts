import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireRole } from '../middleware/auth.js';
import * as c from '../controllers/referrals.js';
import { clientsOnly } from '../services/staffAccounts.js';

const checkLimit = rateLimit({ windowMs: 60_000, limit: process.env.VITEST ? 1000 : 20, standardHeaders: true, legacyHeaders: false });

/** Introducing new clients (services/referrals.ts). */
export const referralsRouter = Router();
referralsRouter.get('/check/:code', checkLimit, c.getCheck); // public: the contact page asks before saying "a client sent you"
referralsRouter.use(requireAuth, clientsOnly, c.ownersOnly);
referralsRouter.get('/', c.getMine);
referralsRouter.post('/claim', checkLimit, c.postClaim);
referralsRouter.post('/:id/seen', c.postSeen);

export const staffReferralsRouter = Router();
staffReferralsRouter.use(requireAuth, requireRole('admin', 'team'));
staffReferralsRouter.get('/', c.getForStaff);
staffReferralsRouter.post('/', c.postForStaff);
staffReferralsRouter.post('/:id/earned', c.postEarned);
staffReferralsRouter.post('/:id/close', c.postClose);
staffReferralsRouter.post('/:id/quiet', c.postQuiet);
staffReferralsRouter.post('/:id/plan', c.postPlan);
