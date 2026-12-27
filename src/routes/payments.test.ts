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

/** As if the ten minutes for undoing it were over. */
const later = (id: string) => Invoice.updateOne({ _id: id }, { $set: { receiptDue: new Date(Date.now() - 1), paidAt: new Date(Date.now() - 11 * 60_000) } });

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
    expect((await request(app).post(`/api/invoices/${id}/refund`).set(staff)).status).toBe(409); // still a mistake that can be undone
    await later(id);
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

describe('invoice dates and interrupted payments', () => {
  it('refuses to issue a draft whose due day has passed, and lets it be cleared', async () => {
    const id = (await request(app).post('/api/invoices').set(staff).send({ ...draft, dueDate: new Date(Date.now() - 2 * 864e5) })).body.data._id;
    expect((await request(app).post(`/api/invoices/${id}/issue`).set(staff)).body.error.code).toBe('due_date_passed');
    const cleared = await request(app).patch(`/api/invoices/${id}`).set(staff).send({ dueDate: null });
    expect(cleared.body.data.dueDate).toBeUndefined();
    const ok = await request(app).post(`/api/invoices/${id}/issue`).set(staff);
    expect(ok.status).toBe(200);
    expect(new Date(ok.body.data.dueDate).getTime()).toBeGreaterThan(Date.now() + 13 * 864e5);
  });

  it('issues a draft due earlier today', async () => {
    const { startOfDay } = await import('../lib/dates.js');
    const id = (await request(app).post('/api/invoices').set(staff).send({ ...draft, dueDate: startOfDay(new Date()) })).body.data._id;
    expect((await request(app).post(`/api/invoices/${id}/issue`).set(staff)).status).toBe(200);
  });

  it('finishes a payment that was recorded but never marked paid, and tells the client once', async () => {
    const id = await issuedInvoice();
    const { Notification } = await import('../models/Desk.js');
    await Payment.create({ invoiceId: id, provider: 'manual', providerOrderId: `manual-${id}`, amount: 6500000, currency: 'JMD', status: 'paid' });
    const both = await Promise.all([1, 2].map(() => request(app).post(`/api/invoices/${id}/mark-paid`).set(staff)));
    expect(both.some((r) => r.body.data?.status === 'paid')).toBe(true);
    expect((await Invoice.findById(id))!.status).toBe('paid');
    expect(await Payment.countDocuments({ invoiceId: id })).toBe(1);
    const { paymentReceipts } = await import('../jobs/paymentReceipts.js');
    await later(id); await Promise.all([1, 2].map(() => paymentReceipts.run(new Date()))); await paymentReceipts.run(new Date());
    expect(await Notification.countDocuments({ title: /Payment received/, url: `/portal/invoices/${id}` })).toBe(1);
  });

  it('refuses a currency that isn’t one', async () => {
    expect((await request(app).post('/api/invoices').set(staff).send({ ...draft, currency: 'J$1' })).status).toBe(422);
  });
});
