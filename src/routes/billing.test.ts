import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Stand in for Clerk: the principal comes from headers here, but is still read ONLY from the (mocked) verified session.
vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  return {
    clerkConfigured: true,
    authenticate: (_q: unknown, _s: unknown, next: () => void) => next(),
    optionalAuth: (_q: unknown, _s: unknown, next: () => void) => next(),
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

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  process.env.PORTAL_ENABLED = 'true'; // these tests cover the portal flow (redirects back into /portal)
  // This file tests the NOT-configured path, whatever the developer's .env says.
  process.env.WIPAY_ACCOUNT_NUMBER = '';
  process.env.WIPAY_API_KEY = '';
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const alice = { 'x-test-user': 'user_alice' };
const bob = { 'x-test-user': 'user_bob' };
const draft = {
  clerkUserId: 'user_alice', clientName: 'Alice', clientEmail: 'alice@example.com', currency: 'usd',
  lineItems: [{ description: 'Design', quantity: 2, unitAmount: 150000 }, { description: 'Build', quantity: 1, unitAmount: 50000 }],
};

describe('invoices', () => {
  it('computes the total on the server and ignores a client-supplied one', async () => {
    const r = await request(app).post('/api/invoices').set(staff).send({ ...draft, total: 1 });
    expect(r.status).toBe(201);
    expect(r.body.data.total).toBe(350000);
  });

  it('refuses invoice creation to clients', async () => {
    expect((await request(app).post('/api/invoices').set(alice).send(draft)).status).toBe(403);
  });

  it('hides drafts and other clients\' invoices behind the same 404', async () => {
    const id = (await request(app).post('/api/invoices').set(staff).send(draft)).body.data._id;
    expect((await request(app).get(`/api/invoices/${id}`).set(alice)).status).toBe(404); // still a draft
    await request(app).post(`/api/invoices/${id}/issue`).set(staff);
    expect((await request(app).get(`/api/invoices/${id}`).set(alice)).status).toBe(200);
    expect((await request(app).get(`/api/invoices/${id}`).set(bob)).status).toBe(404); // someone else's
    expect((await request(app).get('/api/invoices').set(bob)).body.data).toHaveLength(0);
  });

  it('will not issue twice (issued invoices are immutable)', async () => {
    const id = (await request(app).post('/api/invoices').set(staff).send(draft)).body.data._id;
    expect((await request(app).post(`/api/invoices/${id}/issue`).set(staff)).status).toBe(200);
    expect((await request(app).post(`/api/invoices/${id}/issue`).set(staff)).status).toBe(409);
  });

  it('reports payment as unavailable rather than faking a checkout when WiPay is not configured', async () => {
    const id = (await request(app).post('/api/invoices').set(staff).send(draft)).body.data._id;
    await request(app).post(`/api/invoices/${id}/issue`).set(staff);
    expect((await request(app).post(`/api/invoices/${id}/checkout`).set(alice)).status).toBe(503);
  });
});

describe('payment return', () => {
  it('sends a return with no known order to the portal as an error, and marks nothing paid', async () => {
    const r = await request(app).get('/api/webhooks/wipay/return').query({ order_id: 'INV-0-1', transaction_id: 'x', status: 'success', hash: 'bad' });
    expect(r.status).toBe(303);
    expect(r.headers.location).toContain('checkout=error');
  });
});

describe('files', () => {
  it('says storage is unavailable when Cloudinary is not configured', async () => {
    expect((await request(app).post('/api/files/sign').set(alice)).status).toBe(503);
  });
});
