import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/hectyk-test'; });

// Real renderer, fake Resend: a job passing incomplete template data fails here.
vi.mock('../services/email.js', async () => {
  const { renderEmail } = await import('../email/templates.js');
  const defaults = { dashboard_url: 'https://app.test/portal', settings_url: 'https://app.test/s', support_url: 'https://app.test/h', admin_url: 'https://app.test', team_email: 'team@app.test' };
  return {
    teamAddress: () => 'team@app.test',
    sendTemplate: async (o: { template: string; data: Record<string, string> }) => {
      try { renderEmail(o.template, o.data, { defaults, allowHttp: true }); return { status: 'accepted', providerId: 'test' }; }
      catch (e) { return { status: 'failed', error: (e as Error).message }; }
    },
  };
});

// WiPay lookups are stubbed per test; everything else in the module is real.
const retrieve = vi.fn();
vi.mock('../services/wipay.js', async (orig) => ({ ...(await orig<object>()), wapiConfigured: true, retrieveTransaction: (id: string) => retrieve(id) }));

const { acquire, release, runOnce } = await import('./runner.js');
const { invoiceReminders } = await import('./invoiceReminders.js');
const { meetingReminders } = await import('./meetingReminders.js');
const { noteReminders } = await import('./noteReminders.js');
const { wipayReconcile } = await import('./wipayReconcile.js');
const { EmailLog } = await import('../models/EmailLog.js');
const { Invoice, Payment } = await import('../models/Invoice.js');
const { Meeting, Notification } = await import('../models/Desk.js');
const { ClientNote } = await import('../models/Admin.js');

let mongod: MongoMemoryServer;
beforeAll(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); }, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(async () => { await mongoose.connection.db!.dropDatabase(); retrieve.mockReset(); });

const DAY = 864e5, MIN = 60_000;
let seq = 0;
const invoice = (o: Record<string, unknown>) => Invoice.create({
  number: `HX-T${++seq}`, clerkUserId: 'user_a', clientName: 'Alice', clientEmail: 'alice@example.com', currency: 'JMD',
  lineItems: [{ description: 'Site', quantity: 1, unitAmount: 50000 }], total: 50000, status: 'issued', ...o,
});
const sent = (template: string) => EmailLog.find({ template, status: 'accepted' }).lean();

describe('job lease', () => {
  it('lets exactly one instance run a due job, then waits for the interval', async () => {
    const now = new Date();
    const [a, b] = await Promise.all([acquire('j', 'one', now), acquire('j', 'two', now)]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    await release('j', a ? 'one' : 'two', 60 * MIN, { result: 'ok' }, now);
    expect(await acquire('j', 'three', new Date(now.getTime() + 30 * MIN))).toBe(false); // not due yet
    expect(await acquire('j', 'three', new Date(now.getTime() + 61 * MIN))).toBe(true);
  });

  it('runs a job once per interval and records errors without throwing', async () => {
    const job = { name: 'k', everyMs: 60 * MIN, run: vi.fn(async () => 'did it') };
    expect(await runOnce(job, 'me')).toBe('did it');
    expect(await runOnce(job, 'me')).toBeNull();
    expect(job.run).toHaveBeenCalledTimes(1);
    const bad = { name: 'bad', everyMs: MIN, run: async () => { throw new Error('boom'); } };
    expect(await runOnce(bad, 'me')).toBeNull();
  });
});

describe('invoice reminders', () => {
  it('sends due-soon and overdue once each, and nothing for a just-issued invoice', async () => {
    const now = new Date();
    await invoice({ issuedAt: new Date(now.getTime() - 5 * DAY), dueDate: new Date(now.getTime() + 2 * DAY) });
    await invoice({ issuedAt: new Date(now.getTime() - 20 * DAY), dueDate: new Date(now.getTime() - 2 * DAY) });
    await invoice({ issuedAt: new Date(now.getTime() - MIN), dueDate: new Date(now.getTime() + 2 * DAY) }); // fresh
    await invoice({ status: 'paid', issuedAt: new Date(now.getTime() - 20 * DAY), dueDate: new Date(now.getTime() - 2 * DAY) });
    await invoiceReminders.run(now);
    await invoiceReminders.run(now);
    expect(await sent('due-soon')).toHaveLength(1);
    expect(await sent('overdue')).toHaveLength(1);
    expect(await EmailLog.countDocuments({ status: 'failed' })).toBe(0);
  });

  it('respects a client who turned invoice reminders off', async () => {
    const { Preference } = await import('../models/Work.js');
    await Preference.create({ clerkUserId: 'user_a', emails: { invoices: false } });
    const now = new Date();
    await invoice({ issuedAt: new Date(now.getTime() - 20 * DAY), dueDate: new Date(now.getTime() - 2 * DAY) });
    await invoiceReminders.run(now);
    expect(await sent('overdue')).toHaveLength(0);
    expect(await EmailLog.countDocuments({ template: 'overdue', error: 'opted out' })).toBe(1);
  });
});

describe('meeting reminders', () => {
  it('reminds once, the day before a confirmed meeting', async () => {
    const real = Date.now();
    await Meeting.create({ clerkUserId: 'user_a', email: 'alice@example.com', title: 'Kickoff', status: 'confirmed', startsAt: new Date(real + 26 * 36e5), durationMinutes: 30, timezone: 'America/Jamaica' });
    await Meeting.create({ clerkUserId: 'user_a', email: 'alice@example.com', title: 'Later', status: 'confirmed', startsAt: new Date(real + 5 * DAY), durationMinutes: 30, timezone: 'America/Jamaica' });
    await Meeting.create({ clerkUserId: 'user_a', email: 'alice@example.com', title: 'Gone', status: 'cancelled', startsAt: new Date(real + 26 * 36e5) });
    const now = new Date(real + 2 * 36e5); // two hours on: Kickoff is 24h away and was confirmed > 1h ago
    await meetingReminders.run(now);
    await meetingReminders.run(now);
    expect(await sent('meeting-reminder')).toHaveLength(1);
  });
});

describe('note reminders', () => {
  it('puts a due reminder in the staff inbox once', async () => {
    await ClientNote.create({ clientId: 'user_a', body: 'Call about renewal', remindAt: new Date(Date.now() - MIN), createdBy: 'staff_1' });
    await ClientNote.create({ clientId: 'user_a', body: 'Not yet', remindAt: new Date(Date.now() + DAY), createdBy: 'staff_1' });
    await noteReminders.run(new Date());
    await noteReminders.run(new Date());
    expect(await Notification.countDocuments({ clerkUserId: 'staff', title: 'Reminder' })).toBe(1);
  });
});

describe('WiPay reconciliation', () => {
  const order = (n: number, ageMin = 30) => ({ orderId: `HX-${n}-1`, transactionId: `tx-${n}`, total: 50000, createdAt: new Date(Date.now() - ageMin * MIN) });
  const ok = (o: ReturnType<typeof order>) => ({ status: 'success', transactionId: o.transactionId, orderId: o.orderId, total: '500.00', currency: 'JMD' });

  it('marks an invoice paid only when WiPay confirms the exact transaction', async () => {
    const o = order(1);
    const inv = await invoice({ wipayOrders: [o] });
    retrieve.mockResolvedValue(ok(o));
    await wipayReconcile.run(new Date());
    expect((await Invoice.findById(inv.id))!.status).toBe('paid');
    expect(await Payment.countDocuments({ providerOrderId: 'tx-1', status: 'paid' })).toBe(1);
    expect(await sent('paid')).toHaveLength(1);
    // Next run: already recorded, no second lookup.
    await wipayReconcile.run(new Date(Date.now() + 3 * 36e5));
    expect(retrieve).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a failed transaction', { status: 'failed' }],
    ['a different amount', { total: '5.00' }],
    ['a different order', { orderId: 'HX-other-1' }],
    ['a different currency', { currency: 'USD' }],
  ])('changes nothing for %s', async (_n, diff) => {
    const o = order(2);
    const inv = await invoice({ wipayOrders: [o] });
    retrieve.mockResolvedValue({ ...ok(o), ...diff });
    await wipayReconcile.run(new Date());
    expect((await Invoice.findById(inv.id))!.status).toBe('issued');
    expect(await Payment.countDocuments({})).toBe(0);
  });

  it('changes nothing when WiPay has no such transaction or is unreachable', async () => {
    const inv = await invoice({ wipayOrders: [order(3)] });
    retrieve.mockResolvedValueOnce(null);
    await wipayReconcile.run(new Date());
    retrieve.mockRejectedValueOnce(new Error('timeout'));
    await expect(wipayReconcile.run(new Date(Date.now() + 20 * MIN))).rejects.toThrow('timeout'); // runner logs it; next run retries
    expect((await Invoice.findById(inv.id))!.status).toBe('issued');
  });

  it('leaves very new checkouts alone (the customer may still be paying) and backs off repeat lookups', async () => {
    await invoice({ wipayOrders: [order(4, 5)] });
    await wipayReconcile.run(new Date());
    expect(retrieve).not.toHaveBeenCalled();
    const o = order(5);
    await invoice({ wipayOrders: [o] });
    retrieve.mockResolvedValue({ ...ok(o), status: 'failed' });
    await wipayReconcile.run(new Date());
    await wipayReconcile.run(new Date(Date.now() + 5 * MIN)); // too soon to ask again
    expect(retrieve).toHaveBeenCalledTimes(1);
  });

  it('flags a second successful checkout on an already-paid invoice for review', async () => {
    const o = order(6);
    const inv = await invoice({ status: 'paid', paidAt: new Date(), wipayOrders: [o] });
    retrieve.mockResolvedValue(ok(o));
    await wipayReconcile.run(new Date());
    expect((await Invoice.findById(inv.id))!.status).toBe('paid');
    expect(await Payment.countDocuments({ providerOrderId: 'tx-6', status: 'needs_review' })).toBe(1);
  });
});
