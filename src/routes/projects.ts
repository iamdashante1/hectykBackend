import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import * as c from '../controllers/projects.js';
import * as mail from '../controllers/projectEmails.js';
import { whenOn } from '../services/flags.js';

export const projectsRouter = Router();
projectsRouter.use(requireAuth);
projectsRouter.get('/', c.getProjects);
projectsRouter.post('/requests', whenOn('project-requests'), c.postProjectRequest); // a client's own brief
projectsRouter.get('/:id', c.getById);
projectsRouter.post('/', requireRole('admin', 'team'), c.postProjects);
projectsRouter.get('/:id/emails', requireRole('admin', 'team'), mail.getProjectEmails);
projectsRouter.post('/:id/emails', requireRole('admin', 'team'), mail.postProjectEmail); // staff send one of the project emails
projectsRouter.patch('/:id', requireRole('admin', 'team'), c.patchById);

// ---- delivery items (purchased add-ons) ----
export const deliveryRouter = Router();
deliveryRouter.use(requireAuth);
deliveryRouter.get('/', c.getDelivery);
deliveryRouter.patch('/:id', requireRole('admin', 'team'), c.patchDeliveryById);

// ---- onboarding: one record per client, saved as they go ----
export const onboardingRouter = Router();
onboardingRouter.use(requireAuth);
onboardingRouter.get('/', c.getOnboarding);
onboardingRouter.put('/', c.putOnboarding);
onboardingRouter.get('/details', c.getOnboardingDetails);
onboardingRouter.put('/details', c.putOnboardingDetails);
onboardingRouter.post('/complete', c.postOnboardingComplete);

// ---- preferences: a person's mascot, theme, motion, text and email choices (their own, not the account owner's) ----
export const preferencesRouter = Router();
preferencesRouter.use(requireAuth);
preferencesRouter.get('/', c.getPreferences);
preferencesRouter.put('/', c.putPreferences);
