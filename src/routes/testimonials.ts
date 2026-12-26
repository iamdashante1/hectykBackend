import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../middleware/auth.js';
import * as c from '../controllers/testimonials.js';

// Every save alerts the team, so it can't be repeated endlessly.
const saveLimit = rateLimit({
  windowMs: 60 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.principal!.clerkUserId,
  message: { error: { code: 'rate_limited', message: 'Too many changes. Please try again in an hour.' } },
});

/** Reviews of working with us. Staff's side is in routes/admin.ts (/api/staff/testimonials). */
export const testimonialsRouter = Router();
testimonialsRouter.get('/', c.getPublished); // public: the website
testimonialsRouter.get('/mine', requireAuth, c.getMine);
testimonialsRouter.put('/mine', requireAuth, saveLimit, c.putMine);
testimonialsRouter.get('/mine/ask', requireAuth, c.getAsk);
testimonialsRouter.post('/mine/ask/close', requireAuth, c.closeAsk);
testimonialsRouter.delete('/mine', requireAuth, c.deleteMine);
