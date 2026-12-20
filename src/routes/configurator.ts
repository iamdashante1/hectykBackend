import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../middleware/auth.js';
import * as c from '../controllers/configurator.js';

const limit = rateLimit({ windowMs: 15 * 60_000, limit: 200, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'rate_limited', message: 'Too many requests. Please try again later.' } } });

export const configuratorRouter = Router();
// The configurator lives in the signed-in dashboard, so its API is for signed-in users only.
configuratorRouter.use(requireAuth);
configuratorRouter.post('/recommend', limit, c.postRecommend);
configuratorRouter.post('/price', limit, c.postPrice);
