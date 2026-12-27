import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  return {
    clerkConfigured: true,
    authenticate: (_q: unknown, _s: unknown, next: () => void) => next(),
    optionalAuth: (req: any, _s: unknown, next: () => void) => { const id = req.header('x-test-user'); if (id) req.principal = { clerkUserId: id, role: 'client' }; next(); },
    requireAuth: (req: any, _s: unknown, next: (e?: unknown) => void) => {
      const id = req.header('x-test-user');
      if (!id) return next(unauthorized());
      req.principal = { clerkUserId: id, role: req.header('x-test-role') ?? 'client' };
      next();
    },
    ownerOrStaff: (_q: unknown, _s: unknown, next: () => void) => next(),
    requireRole: (...roles: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) =>
      roles.includes(req.principal?.role) ? next() : next(forbidden()),
  };
});

let mongod: MongoMemoryServer;
let app: import('express').Express;
let version = 0;
const alice = { 'x-test-user': 'user_alice' };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  version = (await request(app).get('/api/catalog')).body.data.version;
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const price = (body: object) => request(app).post('/api/configurator/price').set(alice).send(body);

describe('configurator preview carries the same answers as the final send', () => {
  it('flags a tier that is too small for the page count, so Send is never the first to say so', async () => {
    const r = await price({ tierId: 'signature', items: [], answers: { pages: 40, store: false, booking: 'none' } });
    expect(r.body.data.issues.map((i: { code: string }) => i.code)).toContain('tier_too_small');
  });

  it('shows a store on Momentum as "from" (scoped) rather than a fixed price', async () => {
    const plain = await price({ tierId: 'growth', items: [], growthModule: 'forms', answers: { pages: 8, store: false, booking: 'none' } });
    const store = await price({ tierId: 'growth', items: [], growthModule: 'store', answers: { pages: 8, store: true, booking: 'none' } });
    expect(plain.body.data.estimateKind).toBe('fixed');
    expect(store.body.data.estimateKind).toBe('from');
  });
});

describe('sending the same configuration twice, then a changed one', () => {
  const send = (extra: object, key: string) => request(app).post('/api/quotes').set(alice).send({
    tierId: 'growth', items: [], growthModule: 'forms', name: 'Alice', email: 'alice@example.com', consent: true,
    answers: { pages: 8, store: false, booking: 'none' }, catalogVersion: version, idempotencyKey: key, ...extra,
  });

  it('returns the quote already made for an identical retry', async () => {
    const a = await send({ message: 'same' }, 'cfg-nonce-aaaa1111');
    const b = await send({ message: 'same' }, 'cfg-nonce-aaaa1111');
    expect(a.status).toBe(201);
    expect(b.body.data.number).toBe(a.body.data.number);
  });

  it('makes a new quote when the content (and so the key) changed', async () => {
    const a = await send({ message: 'first' }, 'cfg-nonce-bbbb2222');
    const b = await send({ message: 'changed my mind' }, 'cfg-nonce-cccc3333');
    expect(b.body.data.number).not.toBe(a.body.data.number);
  });
});

describe('care plans come from the catalogue and are recorded, not priced', () => {
  const send = (extra: object, key: string) => request(app).post('/api/quotes').set(alice).send({
    tierId: 'growth', items: [], growthModule: 'forms', name: 'Alice', email: 'alice@example.com', consent: true,
    answers: { pages: 8, store: false, booking: 'none' }, catalogVersion: version, idempotencyKey: key, ...extra,
  });

  it('serves the plans with their monthly-from prices', async () => {
    const plans = (await request(app).get('/api/catalog')).body.data.carePlans;
    expect(plans.map((p: { id: string; fromMonthly: number }) => [p.id, p.fromMonthly])).toEqual([['care', 2500], ['grow', 3500], ['partner', 8500]]);
  });

  it('stores the chosen plan on the quote without changing any total', async () => {
    const without = await send({}, 'cfg-care-aaaa0001');
    const withPlan = await send({ carePlanId: 'grow' }, 'cfg-care-bbbb0002');
    expect(withPlan.status).toBe(201);
    expect(withPlan.body.data.oneTimeTotal).toBe(without.body.data.oneTimeTotal);
    expect(withPlan.body.data.monthlyTotal).toBe(without.body.data.monthlyTotal);
    const Quote = (await import('../models/Quote.js')).Quote;
    expect((await Quote.findOne({ number: withPlan.body.data.number }))!.carePlanId).toBe('grow');
  });

  it('stores who maintains it, and a care plan means us', async () => {
    const Quote = (await import('../models/Quote.js')).Quote;
    const kept = async (extra: object, key: string) => (await Quote.findOne({ number: (await send(extra, key)).body.data.number }))!.upkeep;
    expect(await kept({ upkeep: 'client' }, 'cfg-keep-aaaa0001')).toBe('client');
    expect(await kept({ upkeep: 'hectyk' }, 'cfg-keep-bbbb0002')).toBe('hectyk');
    expect(await kept({ carePlanId: 'grow' }, 'cfg-keep-cccc0003')).toBe('hectyk');
    expect(await kept({}, 'cfg-keep-dddd0004')).toBeUndefined();
    expect((await send({ carePlanId: 'grow', upkeep: 'client' }, 'cfg-keep-eeee0005')).body.error.code).toBe('upkeep_mismatch');
  });

  it('rejects a plan that is not in the catalogue', async () => {
    const r = await send({ carePlanId: 'platinum' }, 'cfg-care-cccc0003');
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('invalid_care_plan');
  });
});

describe('a custom project', () => {
  const ask = { tierId: 'custom', items: [], name: 'Alice', email: 'alice@example.com', consent: true };
  it('can be asked for from the configurator with nothing priced, and is marked for scoping', async () => {
    const r = await request(app).post('/api/quotes').set({ 'x-test-user': 'user_alice' }).send({ ...ask, answers: { pages: 40, multiSite: true, store: false, booking: 'none' } });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ estimateKind: 'custom', oneTimeTotal: 0, lines: [] });
  });
  it('is still refused as an empty add-on request', async () => {
    expect((await request(app).post('/api/quotes').send(ask)).body.error.code).toBe('empty_quote');
  });
});

describe('needs that decide the package', () => {
  const send = (tierId: string, answers: object, extra: object = {}) => request(app).post('/api/quotes').set(alice).send({ tierId, items: [], name: 'Alice', email: 'alice@example.com', consent: true, answers, catalogVersion: version, ...extra });

  it.each(['accounts', 'payments'])('won’t take a request for %s on a package that can’t do it', async (need) => {
    for (const tierId of ['lite', 'starter', 'growth']) {
      const r = await send(tierId, { pages: 3, [need]: true });
      expect(r.status).toBe(422); expect(r.body.error.code).toBe('tier_too_small');
    }
    expect((await send('signature', { pages: 3, [need]: true })).status).toBe(201);
  });

  it('suggests one package for a shop with bookings, and takes exactly what it suggested', async () => {
    const answers = { pages: 6, store: true, booking: 'embed' };
    const s = (await request(app).post('/api/configurator/recommend').set(alice).send({ answers }).expect(200)).body.data;
    expect(s).toMatchObject({ tierId: 'growth', growthModule: 'store' });
    const r = await send(s.tierId, answers, { items: [{ id: 'booking', qty: 1 }], growthModule: 'store' });
    expect(r.status).toBe(201); expect(r.body.data).toMatchObject({ oneTimeTotal: 58500, estimateKind: 'from' });
  });
});
