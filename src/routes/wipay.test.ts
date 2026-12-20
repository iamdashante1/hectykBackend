import { createHash } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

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

const API_KEY = 'test-wipay-key';
let mongod: MongoMemoryServer;
let app: import('express').Express;
let Invoice: typeof import('../models/Invoice.js').Invoice;
let Payment: typeof import('../models/Invoice.js').Payment;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  process.env.PORTAL_ENABLED = 'true'; // these tests cover the portal flow (redirects back into /portal)
  process.env.WIPAY_ACCOUNT_NUMBER = '1234567890';
  process.env.WIPAY_API_KEY = API_KEY;
  process.env.WIPAY_ENVIRONMENT = 'sandbox';
  process.env.API_PUBLIC_URL = 'http://localhost:4100';
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  ({ Invoice, Payment } = await import('../models/Invoice.js'));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
afterEach(() => { globalThis.fetch = realFetch; });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const alice = { 'x-test-user': 'user_alice' };
const draft = {
  clerkUserId: 'user_alice', clientName: 'Alice Smith', clientEmail: 'alice@example.com', currency: 'JMD',
  lineItems: [{ description: 'Design', quantity: 1, unitAmount: 6500000 }],
};
const md5 = (s: string) => createHash('md5').update(s).digest('hex');

/** Stand in for WiPay's /payments/request and capture what we sent. */
function mockWipay(transactionId = 'SB-12-1-TX1') {
  const sent: any[] = [];
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    if (String(url).includes('wipayfinancial.com')) {
      sent.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ url: 'https://jmsb.wipayfinancial.com/checkout/payment?x=1', message: 'OK', transaction_id: transactionId }), { status: 200 });
    }
    return realFetch(url, init);
  }) as never;
  return sent;
}

async function issuedInvoice() {
  const id = (await request(app).post('/api/invoices').set(staff).send(draft)).body.data._id;
  await request(app).post(`/api/invoices/${id}/issue`).set(staff);
  return id as string;
}

describe('WiPay checkout', () => {
  it('asks WiPay for the server-side total in the right shape and stores the order', async () => {
    const sent = mockWipay();
    const id = await issuedInvoice();
    const r = await request(app).post(`/api/invoices/${id}/checkout`).set(alice).send({ total: 1 });
    expect(r.status).toBe(200);
    expect(r.body.data.url).toContain('wipayfinancial.com/checkout');
    expect(sent[0].url).toBe('https://jmsb.wipayfinancial.com/plugins/payments/request');
    expect(sent[0].body).toMatchObject({ account_number: 1234567890, country_code: 'JM', currency: 'JMD', total: '65000.00', method: 'credit_card_co', environment: 'sandbox', fee_structure: 'merchant_absorb', response_url: 'http://localhost:4100/api/webhooks/wipay/return' });
    expect(sent[0].body.order_id).toMatch(/^[a-zA-Z0-9_-]+$/);
    const inv = await Invoice.findById(id);
    expect(inv!.wipayOrders).toHaveLength(1);
    expect(inv!.wipayOrders[0]!.total).toBe(6500000);
  });

  it('will not start a checkout for a draft or for someone else\'s invoice', async () => {
    mockWipay();
    const draftId = (await request(app).post('/api/invoices').set(staff).send(draft)).body.data._id;
    expect((await request(app).post(`/api/invoices/${draftId}/checkout`).set(alice)).status).toBe(404); // drafts are invisible to the client
    const id = await issuedInvoice();
    expect((await request(app).post(`/api/invoices/${id}/checkout`).set({ 'x-test-user': 'user_bob' })).status).toBe(404);
  });

  it('says so when WiPay rejects the request', async () => {
    globalThis.fetch = vi.fn(async (url: any, init: any) => String(url).includes('wipayfinancial.com') ? new Response(JSON.stringify({ message: 'bad', url: '', transaction_id: '' }), { status: 400 }) : realFetch(url, init)) as never;
    const id = await issuedInvoice();
    expect((await request(app).post(`/api/invoices/${id}/checkout`).set(alice)).status).toBe(502);
  });
});

describe('WiPay return', () => {
  async function started() {
    mockWipay(`SB-${Math.random().toString(36).slice(2, 8)}`);
    const id = await issuedInvoice();
    await request(app).post(`/api/invoices/${id}/checkout`).set(alice);
    const inv = (await Invoice.findById(id))!;
    const o = inv.wipayOrders[0]!;
    return { id, o, hash: md5(`${o.transactionId}65000.00${API_KEY}`) };
  }
  const ret = (q: Record<string, string | undefined>) => request(app).get('/api/webhooks/wipay/return').query(q);

  it('marks the invoice paid on a valid hash, once, even if the customer returns twice', async () => {
    const { id, o, hash } = await started();
    const q = { order_id: o.orderId, transaction_id: o.transactionId, status: 'success', hash, total: '1.00' }; // echoed total is ignored
    const r1 = await ret(q);
    expect(r1.status).toBe(303);
    expect(r1.headers.location).toContain(`/portal/invoices/${id}?checkout=success`);
    expect((await Invoice.findById(id))!.status).toBe('paid');
    await ret(q);
    expect(await Payment.countDocuments({ invoiceId: id })).toBe(1);
  });

  it('does not mark paid on a wrong hash, a wrong transaction id, or a missing hash', async () => {
    const { id, o, hash } = await started();
    for (const q of [
      { order_id: o.orderId, transaction_id: o.transactionId, status: 'success', hash: 'f'.repeat(32) },
      { order_id: o.orderId, transaction_id: 'SB-forged', status: 'success', hash },
      { order_id: o.orderId, transaction_id: o.transactionId, status: 'success' },
    ]) {
      const r = await ret(q);
      expect(r.headers.location).toContain('checkout=error');
    }
    expect((await Invoice.findById(id))!.status).toBe('issued');
  });

  it('leaves the invoice payable when the card payment failed', async () => {
    const { id, o } = await started();
    const r = await ret({ order_id: o.orderId, transaction_id: o.transactionId, status: 'failed' });
    expect(r.headers.location).toContain('checkout=failed');
    expect((await Invoice.findById(id))!.status).toBe('issued');
  });

  it('only an admin can record a refund, and only on a paid invoice', async () => {
    const { id, o, hash } = await started();
    expect((await request(app).post(`/api/invoices/${id}/refund`).set(staff)).status).toBe(409);
    await ret({ order_id: o.orderId, transaction_id: o.transactionId, status: 'success', hash });
    expect((await request(app).post(`/api/invoices/${id}/refund`).set(alice)).status).toBe(403);
    expect((await request(app).post(`/api/invoices/${id}/refund`).set(staff)).status).toBe(200);
    expect((await Invoice.findById(id))!.status).toBe('refunded');
  });
});

describe('conflicting actions', () => {
  async function started(txn: string) {
    mockWipay(txn);
    const id = await issuedInvoice();
    await request(app).post(`/api/invoices/${id}/checkout`).set(alice);
    const o = (await Invoice.findById(id))!.wipayOrders[0]!;
    return { id, o, hash: md5(`${o.transactionId}65000.00${API_KEY}`) };
  }
  const ret = (q: Record<string, string | undefined>) => request(app).get('/api/webhooks/wipay/return').query(q);

  it('staff cannot start a card payment in the clients name', async () => {
    mockWipay();
    const id = await issuedInvoice();
    expect((await request(app).post(`/api/invoices/${id}/checkout`).set(staff)).status).toBe(403);
  });

  it('keeps a durable review record when a customer pays an invoice that staff voided meanwhile', async () => {
    const { id, o, hash } = await started('SB-void-1');
    expect((await request(app).post(`/api/invoices/${id}/void`).set(staff)).status).toBe(409); // checkout just opened: must confirm
    expect((await request(app).post(`/api/invoices/${id}/void`).set(staff).send({ confirm: true })).status).toBe(200);
    const r = await ret({ order_id: o.orderId, transaction_id: o.transactionId, status: 'success', hash });
    expect(r.headers.location).toContain('checkout=review');
    expect((await Invoice.findById(id))!.status).toBe('void'); // never resurrected
    expect((await Payment.findOne({ providerOrderId: o.transactionId }))!.status).toBe('needs_review');
  });

  it('flags a second card payment for an invoice that was already paid, and does not double-count revenue', async () => {
    const first = await started('SB-dup-1');
    await ret({ order_id: first.o.orderId, transaction_id: first.o.transactionId, status: 'success', hash: first.hash });
    // a second checkout opened in another tab before the first finished
    mockWipay('SB-dup-2');
    await Invoice.updateOne({ _id: first.id }, { $push: { wipayOrders: { orderId: 'DUP-2', transactionId: 'SB-dup-2', total: 6500000 } } });
    const r = await ret({ order_id: 'DUP-2', transaction_id: 'SB-dup-2', status: 'success', hash: md5(`SB-dup-265000.00${API_KEY}`) });
    expect(r.headers.location).toContain('checkout=review');
    expect(await Payment.countDocuments({ invoiceId: first.id, status: 'paid' })).toBe(1);
    expect(await Payment.countDocuments({ invoiceId: first.id, status: 'needs_review' })).toBe(1);
  });

  it('admin can record a bank transfer once; a card payment arriving later goes to review', async () => {
    const { id, o, hash } = await started('SB-manual-1');
    expect((await request(app).post(`/api/invoices/${id}/mark-paid`).set({ ...staff, 'x-test-role': 'team' })).status).toBe(403);
    expect((await request(app).post(`/api/invoices/${id}/mark-paid`).set(staff)).body.error.code).toBe('checkout_in_progress');
    expect((await request(app).post(`/api/invoices/${id}/mark-paid`).set(staff).send({ confirm: true })).status).toBe(200);
    expect((await request(app).post(`/api/invoices/${id}/mark-paid`).set(staff)).status).toBe(409);
    const r = await ret({ order_id: o.orderId, transaction_id: o.transactionId, status: 'success', hash });
    expect(r.headers.location).toContain('checkout=review');
    expect(await Payment.countDocuments({ invoiceId: id, status: 'paid' })).toBe(1);
  });

  it('only a draft or issued invoice can be voided', async () => {
    const { id, o, hash } = await started('SB-void-2');
    await ret({ order_id: o.orderId, transaction_id: o.transactionId, status: 'success', hash });
    expect((await request(app).post(`/api/invoices/${id}/void`).set(staff)).status).toBe(409);
  });

  it('lists payments needing review for staff only, and an admin can close one after refunding', async () => {
    const { id, o, hash } = await started('SB-rev-1');
    await request(app).post(`/api/invoices/${id}/void`).set(staff).send({ confirm: true });
    await ret({ order_id: o.orderId, transaction_id: o.transactionId, status: 'success', hash });
    expect((await request(app).get('/api/invoices/payments/review').set(alice)).status).toBe(403);
    const list = await request(app).get('/api/invoices/payments/review').set(staff);
    const item = list.body.data.find((x: any) => x.transactionId === o.transactionId);
    expect(item.invoice.number).toBeTruthy();
    expect(item.amount).toBe(6500000);
    expect((await request(app).post(`/api/invoices/payments/${item._id}/resolve`).set({ ...staff, 'x-test-role': 'team' })).status).toBe(403);
    expect((await request(app).post(`/api/invoices/payments/${item._id}/resolve`).set(staff)).status).toBe(200);
    expect((await request(app).post(`/api/invoices/payments/${item._id}/resolve`).set(staff)).status).toBe(409);
    const after = await request(app).get('/api/invoices/payments/review').set(staff);
    expect(after.body.data.find((x: any) => x.transactionId === o.transactionId)).toBeUndefined();
  });
});
