import { Router } from 'express';
import { ownerOrStaff, requireAuth, requireRole } from '../middleware/auth.js';
import * as c from '../controllers/invoices.js';
import { notForStaff } from '../services/staffAccounts.js';

export const invoicesRouter = Router();
invoicesRouter.use(requireAuth, ownerOrStaff);
invoicesRouter.get('/', c.getInvoices);
invoicesRouter.get('/plans', c.getPlans); // before /:id
invoicesRouter.get('/:id', c.getById);
invoicesRouter.post('/', requireRole('admin', 'team'), notForStaff, c.postInvoices);
invoicesRouter.patch('/:id', requireRole('admin', 'team'), c.patchById);
invoicesRouter.post('/:id/issue', requireRole('admin', 'team'), c.postByIdIssue);
invoicesRouter.post('/:id/void', requireRole('admin', 'team'), c.postByIdVoid);
invoicesRouter.post('/:id/mark-paid', requireRole('admin'), c.postByIdMarkPaid);
invoicesRouter.post('/:id/undo-paid', requireRole('admin'), c.postByIdUndoPaid);
invoicesRouter.post('/:id/refund', requireRole('admin'), c.postByIdRefund);
