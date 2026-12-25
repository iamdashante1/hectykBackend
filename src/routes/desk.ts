import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import * as c from '../controllers/desk.js';
import { whenOn } from '../services/flags.js';
import { clientsOnly, notForStaff } from '../services/staffAccounts.js';

// ---- support ----
export const supportRouter = Router();
supportRouter.use(requireAuth);
supportRouter.post('/', clientsOnly, whenOn('support'), c.postSupport);
supportRouter.get('/', c.getSupport);
supportRouter.get('/:id', c.getSupportById);
supportRouter.post('/:id/replies', whenOn('support'), c.postSupportByIdReplies);
supportRouter.post('/:id/resolve', requireRole('admin', 'team'), c.postByIdResolve);

// ---- notifications (always the caller's own) ----
export const notificationsRouter = Router();
notificationsRouter.use(requireAuth);
notificationsRouter.get('/', c.getNotifications);
notificationsRouter.post('/read-all', c.postNotificationsReadAll);
notificationsRouter.post('/:id/read', c.postNotificationsByIdRead);

// ---- meetings ----
export const meetingsRouter = Router();
meetingsRouter.use(requireAuth);
meetingsRouter.post('/', clientsOnly, whenOn('meetings'), c.postMeetings);
meetingsRouter.get('/', c.getMeetings);
meetingsRouter.get('/:id', c.getMeetingsById);
meetingsRouter.post('/schedule', requireRole('admin', 'team'), notForStaff, c.postMeetingsSchedule);
meetingsRouter.post('/:id/confirm', requireRole('admin', 'team'), c.postMeetingsByIdConfirm);
meetingsRouter.post('/:id/follow-up', requireRole('admin', 'team'), c.postMeetingsByIdFollowUp);
meetingsRouter.post('/:id/cancel', c.postMeetingsByIdCancel);
