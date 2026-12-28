import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireRole } from '../middleware/auth.js';
import * as c from '../controllers/admin.js';
import * as staff from '../controllers/staff.js';
import * as signing from '../controllers/signing.js';
import * as emails from '../controllers/emails.js';
import { postDirectEmail } from '../controllers/projectEmails.js';
import * as flags from '../controllers/flags.js';
import * as newsletter from '../controllers/newsletter.js';
import * as testimonials from '../controllers/testimonials.js';
import * as bans from '../controllers/bans.js';
import * as legal from '../controllers/legal.js';
import * as paymentDetails from '../controllers/paymentDetails.js';
import * as offers from '../controllers/offers.js';
import * as retainers from '../controllers/retainers.js';
import { notForStaff } from '../services/staffAccounts.js';

const staffOnly = [requireAuth, requireRole('admin', 'team')];

export const adminRouter = Router();
adminRouter.use(...staffOnly);
adminRouter.get('/inquiries', c.getInquiries);
adminRouter.post('/inquiries', c.postInquiries); // someone who phoned, or was introduced
adminRouter.get('/inquiries/due', c.getInquiriesDue);
adminRouter.get('/inquiries/:id', c.getInquiriesById);
adminRouter.patch('/inquiries/:id', c.patchInquiriesById);
adminRouter.post('/inquiries/:id/notes', c.postInquiriesByIdNotes);
adminRouter.post('/inquiries/:id/convert', c.postInquiriesByIdConvert);
adminRouter.get('/testimonials', testimonials.getForStaff);
adminRouter.patch('/testimonials/:id', testimonials.patchForStaff); // publish a client's review on the website, or not
adminRouter.get('/config', c.getConfig);
adminRouter.post('/clients', notForStaff, c.postClients);
adminRouter.get('/clients/:id', c.getClientsById);
adminRouter.patch('/clients/:id', notForStaff, c.patchClientsById);
adminRouter.post('/clients/:id/link', notForStaff, c.postClientsByIdLink);
adminRouter.post('/clients/invite', notForStaff, c.postClientsInvite);
// Banning a client (services/bans.ts): admins only.
adminRouter.get('/clients/:id/ban', requireRole('admin'), bans.getBan);
adminRouter.put('/clients/:id/ban', requireRole('admin'), bans.putBan);
adminRouter.delete('/clients/:id/ban', requireRole('admin'), bans.deleteBan);
adminRouter.get('/clients/:clientId/notes', c.getClientsByClientIdNotes);
adminRouter.post('/clients/:clientId/notes', c.postClientsByClientIdNotes);
adminRouter.patch('/notes/:noteId', c.patchNotesByNoteId);
adminRouter.delete('/notes/:noteId', c.deleteNotesByNoteId);
adminRouter.get('/reminders', c.getReminders);
adminRouter.get('/expenses', c.getExpenses);
adminRouter.post('/expenses', c.postExpenses);
adminRouter.get('/expenses/:id', c.getExpensesById);
adminRouter.patch('/expenses/:id', c.patchExpensesById);
adminRouter.delete('/expenses/:id', c.deleteExpensesById);
adminRouter.get('/reports/summary', c.getReportsSummary);
adminRouter.get('/reports/export.csv', c.getReportsExportCsv);
adminRouter.get('/audit', c.getAudit);
adminRouter.get('/contracts', c.getContracts);
adminRouter.get('/contracts/:id', c.getContractsById);
adminRouter.post('/contracts', notForStaff, c.postContracts);
adminRouter.patch('/contracts/:id', c.patchContractsById);
adminRouter.post('/contracts/:id/send', signing.postContractSend);
adminRouter.post('/contracts/:id/resend', signing.postContractResend);
// Monthly billing (controllers/retainers.ts; invoices drafted by jobs/retainerInvoices.ts).
adminRouter.get('/retainers', retainers.getRetainers);
adminRouter.get('/retainers/:id', retainers.getRetainerById);
adminRouter.post('/retainers', notForStaff, retainers.postRetainer);
adminRouter.patch('/retainers/:id', retainers.patchRetainer);
adminRouter.post('/retainers/:id/renewal-notice', retainers.postRetainerRenewalNotice);
adminRouter.get('/newsletter', newsletter.getNewsletter);
adminRouter.post('/newsletter/issues', newsletter.postIssue);
adminRouter.put('/newsletter/issues/:id', newsletter.putIssue);
adminRouter.delete('/newsletter/issues/:id', newsletter.deleteIssue);
adminRouter.post('/newsletter/issues/:id/send', newsletter.postIssueSend);
adminRouter.post('/newsletter/issues/:id/schedule', newsletter.postIssueSchedule);
adminRouter.post('/newsletter/issues/:id/unschedule', newsletter.postIssueUnschedule);
adminRouter.post('/newsletter/test', newsletter.postNewsletterTest);
adminRouter.post('/newsletter/send', newsletter.postNewsletterSend);
// Every email the server sent, what became of it, and what is set up.
const testLimit = rateLimit({ windowMs: 10 * 60_000, limit: process.env.VITEST ? 1000 : 5, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'rate_limited', message: 'That’s enough tests for now. Try again in a few minutes.' } } });
adminRouter.get('/emails', emails.getEmails);
adminRouter.post('/emails/:id/resend', emails.postEmailResend);
adminRouter.post('/emails/send', postDirectEmail); // any project email, to a chosen address
adminRouter.post('/emails/test', testLimit, emails.postEmailTest);
// Promos (services/offers.ts): team members can see them, admins make and change them.
adminRouter.get('/offers', offers.getStaffOffers);
adminRouter.get('/offers/for', offers.getOfferFor);
adminRouter.post('/offers', requireRole('admin'), offers.postOffer);
adminRouter.patch('/offers/:id', requireRole('admin'), offers.patchOffer);
adminRouter.post('/offers/:id/end', requireRole('admin'), offers.endOffer);
// The bank account clients pay into: admins only, even to look.
adminRouter.get('/payment-details', requireRole('admin'), paymentDetails.getPaymentDetails);
adminRouter.put('/payment-details', requireRole('admin'), paymentDetails.putPaymentDetails);
adminRouter.delete('/payment-details', requireRole('admin'), paymentDetails.deletePaymentDetails);
// Server flags (services/flags.ts): team members can see them, admins switch them.
adminRouter.get('/flags', flags.getFlags);
adminRouter.patch('/flags/:key', requireRole('admin'), flags.patchFlag);
// Changes to the Terms and Privacy Policy (services/legal.ts): admins only, except agreeing yourself.
adminRouter.get('/legal/mine', legal.getMine); // everyone on the team, for themselves
adminRouter.post('/legal/mine/agree', legal.postMine);
adminRouter.post('/legal/mine/sign-out', legal.postSignedOut);
adminRouter.get('/legal', requireRole('admin'), legal.getStaffLegal);
adminRouter.get('/legal/people', requireRole('admin'), legal.getStaffLegalPeople);
adminRouter.post('/legal/people/:id/record', requireRole('admin'), legal.postRecord);
adminRouter.get('/legal/texts/:version', requireRole('admin'), legal.getStaffLegalText);
adminRouter.post('/legal/:version/approve', requireRole('admin'), legal.postApprove);
// Who has studio access (admin or team). Admins only: team members can't grant themselves more.
adminRouter.get('/admins', requireRole('admin'), staff.getStaff);
adminRouter.post('/admins', requireRole('admin'), staff.postStaff);
adminRouter.patch('/admins/:id', requireRole('admin'), staff.patchStaffById);
adminRouter.delete('/admins/:id', requireRole('admin'), staff.deleteStaffById);

// ---------- tasks ----------
export const tasksRouter = Router();
tasksRouter.use(...staffOnly);
tasksRouter.get('/', c.getTasks);
tasksRouter.get('/:id', c.getTasksById);
tasksRouter.post('/', c.postTasks);
tasksRouter.patch('/:id', c.patchTasksById);
tasksRouter.delete('/:id', c.deleteTasksById);
tasksRouter.post('/:id/timer/start', c.postTasksByIdTimerStart);
tasksRouter.post('/:id/timer/stop', c.postTasksByIdTimerStop);

// ---------- device tokens for push ----------
export const devicesRouter = Router();
devicesRouter.use(requireAuth);
devicesRouter.post('/', c.postDevices);
devicesRouter.delete('/:token', c.deleteDevicesByToken);
