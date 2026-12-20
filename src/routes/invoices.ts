import { Router } from 'express';
import { ownerOrStaff, requireAuth, requireRole } from '../middleware/auth.js';
import * as c from '../controllers/invoices.js';

export const invoicesRouter = Router();
invoicesRouter.use(requireAuth, ownerOrStaff);
invoicesRouter.get('/', c.getInvoices);
invoicesRouter.get('/payments/review', requireRole('admin', 'team'), c.getPaymentsReview);
invoicesRouter.post('/payments/:paymentId/resolve', requireRole('admin'), c.postPaymentsByPaymentIdResolve);
invoicesRouter.get('/:id', c.getById);
invoicesRouter.post('/', requireRole('admin', 'team'), c.postInvoices);
invoicesRouter.patch('/:id', requireRole('admin', 'team'), c.patchById);
invoicesRouter.post('/:id/issue', requireRole('admin', 'team'), c.postByIdIssue);
invoicesRouter.get('/:id/pay-link', requireRole('admin', 'team'), c.getByIdPayLink);
invoicesRouter.post('/:id/checkout', c.postByIdCheckout);
invoicesRouter.post('/:id/void', requireRole('admin', 'team'), c.postByIdVoid);
invoicesRouter.post('/:id/mark-paid', requireRole('admin'), c.postByIdMarkPaid);
invoicesRouter.post('/:id/refund', requireRole('admin'), c.postByIdRefund);
