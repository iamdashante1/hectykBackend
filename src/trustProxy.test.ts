import express from 'express';
import rateLimit from 'express-rate-limit';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

// The app sets 'trust proxy' from TRUST_PROXY (1 in production, for Railway's proxy). This checks the behaviour that
// depends on it: with one trusted hop, the rate limiter keys on each visitor's forwarded IP and doesn't throw
// ERR_ERL_UNEXPECTED_X_FORWARDED_FOR.
describe('trust proxy', () => {
  it('gives each forwarded visitor their own rate limit', async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(rateLimit({ windowMs: 60_000, limit: 1, standardHeaders: true, legacyHeaders: false }));
    app.get('/', (req, res) => res.json({ ip: req.ip }));
    const a = await request(app).get('/').set('X-Forwarded-For', '203.0.113.1');
    expect(a.status).toBe(200);
    expect(a.body.ip).toBe('203.0.113.1');
    expect((await request(app).get('/').set('X-Forwarded-For', '203.0.113.2')).status).toBe(200);
    expect((await request(app).get('/').set('X-Forwarded-For', '203.0.113.1')).status).toBe(429);
  });
});
