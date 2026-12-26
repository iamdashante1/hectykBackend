import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import * as c from '../controllers/agreements.js';
import { requireAuth } from '../middleware/auth.js';

const answerLimit = rateLimit({ windowMs: 15 * 60_000, limit: process.env.VITEST ? 1000 : 30, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'rate_limited', message: 'Too many tries. Please wait a few minutes.' } } });

/** Proposals & contracts, for the client they were sent to. Staff write them at /api/quotes and /api/staff/contracts. */
export const agreementsRouter = Router();
agreementsRouter.use(requireAuth);
agreementsRouter.get('/', c.getAgreements);
agreementsRouter.get('/proposals/:id/pdf', c.getProposalFile);
agreementsRouter.post('/proposals/:id/accept', answerLimit, c.postAccept);
agreementsRouter.get('/contracts/:id/file', c.getContractFile);
agreementsRouter.post('/contracts/:id/sign', answerLimit, c.postSign);
