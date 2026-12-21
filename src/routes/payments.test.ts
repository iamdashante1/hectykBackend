import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
let Invoice: typeof import('../models/Invoice.js').Invoice;
let Payment: typeof import('../models/Invoice.js').Payment;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  process.env.PORTAL_ENABLED = 'true';
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  ({ Invoice, Payment } = await import('../models/Invoice.js'));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const team = { ...staff, 'x-test-role': 'team' };
const alice = { 'x-test-user': 'user_alice' };
const draft = {
  clerkUserId: 'user_alice', clientName: 'Alice Smith', clientEmail: 'alice@example.com', currency: 'JMD',
  lineItems: [{ description: 'Design', quantity: 1, unitAmount: 6500000 }],
};

async function issuedInvoice() {
  const id = (await request(app).post('/api/invoices').set(staff).send(draft)).body.data._id;
  await request(app).post(`/api/invoices/${id}/issue`).set(staff);
  return id as string;
}

describe('bank transfer payments', () => {
  it('only an admin records a bank transfer, and only once', async () => {
    const id = await issuedInvoice();
    expect((await request(app).post(`/api/invoices/${id}/mark-paid`).set(team)).status).toBe(403);
    expect((await request(app).post(`/api/invoices/${id}/mark-paid`).set(alice)).status).toBe(403);
    expect((await request(app).post(`/api/invoices/${id}/mark-paid`).set(staff)).status).toBe(200);
    expect((await request(app).post(`/api/invoices/${id}/mark-paid`).set(staff)).status).toBe(409);
    expect((await Invoice.findById(id))!.status).toBe('paid');
    const pays = await Payment.find({ invoiceId: id });
    expect(pays).toHaveLength(1);
    expect(pays[0]).toMatchObject({ provider: 'manual', status: 'paid', amount: 6500000 });
  });

  it('a draft cannot be marked paid', async () => {
    const id = (await request(app).post('/api/invoices').set(staff).send(draft)).body.data._id;
    expect((await request(app).post(`/api/invoices/${id}/mark-paid`).set(staff)).status).toBe(409);
  });

  it('only an admin can record a refund, and only on a paid invoice', async () => {
    const id = await issuedInvoice();
    expect((await request(app).post(`/api/invoices/${id}/refund`).set(staff)).status).toBe(409);
    await request(app).post(`/api/invoices/${id}/mark-paid`).set(staff);
    expect((await request(app).post(`/api/invoices/${id}/refund`).set(alice)).status).toBe(403);
    expect((await request(app).post(`/api/invoices/${id}/refund`).set(staff)).status).toBe(200);
    expect((await Invoice.findById(id))!.status).toBe('refunded');
    expect((await Payment.findOne({ invoiceId: id }))!.status).toBe('refunded');
  });

  it('only a draft or issued invoice can be voided', async () => {
    const id = await issuedInvoice();
    expect((await request(app).post(`/api/invoices/${id}/void`).set(staff)).status).toBe(200);
    expect((await request(app).post(`/api/invoices/${id}/void`).set(staff)).status).toBe(409);
    const paid = await issuedInvoice();
    await request(app).post(`/api/invoices/${paid}/mark-paid`).set(staff);
    expect((await request(app).post(`/api/invoices/${paid}/void`).set(staff)).status).toBe(409);
  });

  it('there is no online checkout or pay link', async () => {
    const id = await issuedInvoice();
    expect((await request(app).post(`/api/invoices/${id}/checkout`).set(alice)).status).toBe(404);
    expect((await request(app).get(`/api/invoices/${id}/pay-link`).set(staff)).status).toBe(404);
  });
});
