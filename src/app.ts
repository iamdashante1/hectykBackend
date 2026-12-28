import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { env } from './config/env.js';
import { errorHandler, notFoundHandler } from './lib/errors.js';
import { alertOnError } from './middleware/alertOnError.js';
import { requestLog } from './lib/logger.js';
import { authenticate, clerkConfigured } from './middleware/auth.js';
import { adminRouter, devicesRouter, tasksRouter } from './routes/admin.js';
import { agreementsRouter } from './routes/agreements.js';
import { approvalsRouter } from './routes/approvals.js';
import { configuratorRouter } from './routes/configurator.js';
import { filesRouter } from './routes/files.js';
import { invoicesRouter } from './routes/invoices.js';
import { meetingsRouter, notificationsRouter, supportRouter } from './routes/desk.js';
import { meRouter, staffRouter, teamRouter } from './routes/team.js';
import { handoverRouter } from './routes/handover.js';
import { legalRouter } from './routes/legal.js';
import { deliveryRouter, onboardingRouter, preferencesRouter, projectsRouter } from './routes/projects.js';
import { referralsRouter, staffReferralsRouter } from './routes/referrals.js';
import { catalogRouter, quotesRouter } from './routes/quotes.js';
import { testimonialsRouter } from './routes/testimonials.js';
import { publicRouter } from './routes/public.js';
import { webhooksRouter } from './routes/webhooks.js';
import { cloudinaryConfigured } from './services/cloudinary.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  // Before the rate limiters: behind Railway's proxy, req.ip must be the visitor, not the proxy.
  app.set('trust proxy', env.TRUST_PROXY);
  app.use(helmet());
  app.use(requestLog);
  app.use(cors({ origin: [env.APP_URL.replace(/\/$/, ''), ...env.CORS_ORIGINS], credentials: true }));
  // Webhooks need the raw body for signature checks, so they mount before the JSON parser.
  // Pictures inside emails. Any mail app may load them, so they are public and not tied to our own site.
  app.use('/email', express.static(fileURLToPath(new URL('../public/email', import.meta.url)), { maxAge: '30d', index: false, setHeaders: (res) => res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin') }));
  app.use('/api/webhooks', express.raw({ type: '*/*', limit: '256kb' }), webhooksRouter);
  app.use(express.json({ limit: '100kb' }));
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }));

  // Liveness vs readiness: readiness reports real dependency state, not an assumed one.
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/ready', (_req, res) => {
    const db = mongoose.connection.readyState === 1;
    res.status(db ? 200 : 503).json({ status: db ? 'ready' : 'degraded', db, clerk: clerkConfigured, cloudinary: cloudinaryConfigured, email: Boolean(env.RESEND_API_KEY && env.EMAIL_FROM), jobs: env.JOBS_ENABLED });
  });

  app.use('/api', authenticate);

  app.use('/api', publicRouter);
  app.use('/api/catalog', catalogRouter);
  app.use('/api/quotes', quotesRouter);
  app.use('/api/configurator', configuratorRouter);
  app.use('/api/projects', projectsRouter);
  app.use('/api/delivery', deliveryRouter);
  app.use('/api/onboarding', onboardingRouter);
  app.use('/api/preferences', preferencesRouter);
  app.use('/api/legal', legalRouter);
  app.use('/api/approvals', approvalsRouter);
  app.use('/api/agreements', agreementsRouter);
  app.use('/api/testimonials', testimonialsRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/meetings', meetingsRouter);
  app.use('/api/invoices', invoicesRouter);
  app.use('/api/files', filesRouter);
  app.use('/api/handover', handoverRouter);
  app.use('/api/me', meRouter);
  app.use('/api/team', teamRouter);
  app.use('/api/referrals', referralsRouter);
  app.use('/api/staff/referrals', staffReferralsRouter);
  app.use('/api/staff', staffRouter);
  app.use('/api/staff', adminRouter);
  app.use('/api/tasks', tasksRouter);
  app.use('/api/devices', devicesRouter);

  app.use(notFoundHandler);
  app.use(alertOnError);
  app.use(errorHandler);
  return app;
}
