import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import * as c from '../controllers/projects.js';
import * as asks from '../controllers/projectAsks.js';
import * as removal from '../controllers/projectRemoval.js';
import * as mail from '../controllers/projectEmails.js';
import { whenOn } from '../services/flags.js';
import { clientsOnly, notForStaff } from '../services/staffAccounts.js';
import rateLimit from 'express-rate-limit';

// Per person: a project ID can't be found by guessing.
const claimLimit = rateLimit({
  windowMs: 15 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false, skipSuccessfulRequests: true, keyGenerator: (req) => req.principal!.clerkUserId,
  message: { error: { code: 'rate_limited', message: 'Too many tries. Wait 15 minutes, or email us and we’ll link it for you.' } },
});

// Every ask alerts the team.
const askLimit = rateLimit({
  windowMs: 60 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.principal!.clerkUserId,
  message: { error: { code: 'rate_limited', message: 'Too many changes. Please try again in an hour, or email us.' } },
});

export const projectsRouter = Router();
projectsRouter.use(requireAuth);
projectsRouter.get('/', c.getProjects);
projectsRouter.post('/requests', clientsOnly, whenOn('project-requests'), c.postProjectRequest); // a client's own brief
projectsRouter.post('/claim', clientsOnly, claimLimit, c.postProjectClaim); // signed up later: brings over work we already had for them
projectsRouter.get('/removed', requireRole('admin', 'team'), removal.getRemoved); // before /:id
projectsRouter.get('/:id', c.getById);
projectsRouter.post('/:id/ask', clientsOnly, askLimit, asks.postAsk); // the client asks to cancel, pause or resume
projectsRouter.delete('/:id/ask', clientsOnly, asks.deleteAsk);
projectsRouter.post('/:id/hide', clientsOnly, removal.postHide); // the client's own list only
projectsRouter.delete('/:id/hide', clientsOnly, removal.deleteHide);
projectsRouter.get('/:id/holds', requireRole('admin', 'team'), removal.getHolds);
projectsRouter.post('/:id/remove', requireRole('admin', 'team'), removal.postRemove);
projectsRouter.post('/:id/restore', requireRole('admin', 'team'), removal.postRestore);
projectsRouter.get('/:id/open-work', requireRole('admin', 'team'), asks.getOpenWork);
projectsRouter.post('/:id/ask/answer', requireRole('admin', 'team'), asks.postAnswer);
projectsRouter.post('/:id/cancel', requireRole('admin', 'team'), asks.postCancel);
projectsRouter.post('/', requireRole('admin', 'team'), notForStaff, c.postProjects);
projectsRouter.get('/:id/emails', requireRole('admin', 'team'), mail.getProjectEmails);
projectsRouter.post('/:id/emails', requireRole('admin', 'team'), mail.postProjectEmail); // staff send one of the project emails
projectsRouter.patch('/:id', requireRole('admin', 'team'), c.patchById);

// ---- delivery items (purchased add-ons) ----
export const deliveryRouter = Router();
deliveryRouter.use(requireAuth);
deliveryRouter.get('/', c.getDelivery);
deliveryRouter.get('/:id', c.getDeliveryById);
deliveryRouter.patch('/:id', requireRole('admin', 'team'), c.patchDeliveryById);

// ---- onboarding: one record per client, saved as they go ----
export const onboardingRouter = Router();
onboardingRouter.use(requireAuth);
onboardingRouter.get('/', c.getOnboarding);
onboardingRouter.put('/', clientsOnly, c.putOnboarding);
onboardingRouter.get('/details', c.getOnboardingDetails);
onboardingRouter.put('/details', clientsOnly, c.putOnboardingDetails);
onboardingRouter.post('/complete', clientsOnly, c.postOnboardingComplete);

// ---- preferences: a person's mascot, theme, motion, text and email choices (their own, not the account owner's) ----
export const preferencesRouter = Router();
preferencesRouter.use(requireAuth);
preferencesRouter.get('/', c.getPreferences);
preferencesRouter.put('/', c.putPreferences);
