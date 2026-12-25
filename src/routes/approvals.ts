import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import * as c from '../controllers/approvals.js';

/** Reviews clients answer in the portal. The page for clients without an account is in routes/public.ts (/api/review/:token). */
export const approvalsRouter = Router();
approvalsRouter.use(requireAuth);
approvalsRouter.get('/', c.getApprovals);
approvalsRouter.post('/:id/answer', c.postAnswer);
approvalsRouter.post('/:id/withdraw', requireRole('admin', 'team'), c.postWithdraw);
