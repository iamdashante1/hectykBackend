import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Same stand-in for Clerk as the other route tests: the principal comes from headers, read only via requireAuth.
vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  return {
    clerkConfigured: true,
    authenticate: (_q: unknown, _s: unknown, next: () => void) => next(),
    optionalAuth: (_q: unknown, _s: unknown, next: () => void) => next(),
    requireAuth: (req: any, _s: unknown, next: (e?: unknown) => void) => {
      const id = req.header('x-test-user');
      if (!id) return next(unauthorized());
      req.principal = { clerkUserId: id, role: req.header('x-test-role') ?? 'client', ...JSON.parse(req.header('x-test-more') ?? '{}') };
      next();
    },
    canSeeInvoices: () => true,
    ownerOrStaff: (_q: unknown, _s: unknown, next: () => void) => next(),
    requireRole: (...roles: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) =>
      roles.includes(req.principal?.role) ? next() : next(forbidden()),
  };
});
vi.mock('@clerk/express', async (orig) => ({ ...(await orig<object>()), getAuth: (req: any) => ({ userId: req.header('x-test-user') ?? null }) }));
vi.hoisted(() => Object.assign(process.env, { PORTAL_ENABLED: 'true', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789', TRUST_PROXY: '1' }));
const verified = vi.hoisted(() => new Map<string, string>());
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {}, isOnboarded: async () => false, searchUsers: async () => [], inviteUser: async () => 'sent', findUserByEmail: async () => null, listStaff: async () => [],
  describeUsers: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { id, name: `Name of ${id}`, email: `${id}@example.com` }])),
  getUserEmail: async (id: string) => verified.get(id) ?? `${id}@example.com`, hasVerifiedEmail: async () => true,
}));

let mongod: MongoMemoryServer, app: import('express').Express;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  await Promise.all([Referral.init(), ReferralLink.init(), Invoice.init()]);
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const { Referral, ReferralLink } = await import('../models/Referral.js');
const { Project } = await import('../models/Work.js');
const { Inquiry } = await import('../models/Inquiry.js');
const { Invoice } = await import('../models/Invoice.js');
const { Quote } = await import('../models/Quote.js');
const { Retainer } = await import('../models/Retainer.js');
const { Membership } = await import('../models/Team.js');
const { Notification } = await import('../models/Desk.js');
const { EmailLog } = await import('../models/EmailLog.js');
const { Client, Task } = await import('../models/Admin.js');
const { Ban } = await import('../models/Ban.js');
const { forgetFlags, setFlag } = await import('../services/flags.js');
const R = await import('../services/referrals.js');
const { referralRewards } = await import('../jobs/referralRewards.js');
const { retainerInvoices } = await import('../jobs/retainerInvoices.js');
const { leadReminders } = await import('../jobs/leadReminders.js');
const { leadCleanup } = await import('../jobs/leadCleanup.js');
const { invoiceReminders } = await import('../jobs/invoiceReminders.js');
const { paymentReceipts } = await import('../jobs/paymentReceipts.js');
const { hashEmail } = await import('../services/bans.js');

const DAY = 864e5, NOW = new Date('2027-02-10T15:00:00Z'), later = (days: number) => new Date(NOW.getTime() + days * DAY);
const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const as = (id: string, more?: object) => ({ 'x-test-user': id, ...(more ? { 'x-test-more': JSON.stringify(more) } : {}) });
let n = 0;
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  verified.clear(); await setFlag('referrals', true, undefined, 'x'); await referrer();
});
const referrer = (id = 'ann', status: 'launched' | 'requested' = 'launched') => Project.create({ clerkUserId: id, name: `Site of ${id}`, status, createdAt: new Date('2026-01-01') });
const link = async (id = 'ann') => (await request(app).get('/api/referrals').set(as(id)).expect(200)).body.data.link as string;
const code = async (id = 'ann') => (await link(id)).split('/').pop()!;
const enquire = async (email = 'kim@example.com', ref?: string) => request(app).post('/api/inquiries').set('x-forwarded-for', `10.0.0.${++n}`).send({ name: 'Kim Lee', email, message: 'I would like a new website please.', consent: true, ref: ref ?? (await code()) });
const quote = (o: object = {}) => Quote.create({ number: `Q-${++n}`, tierId: 'starter', lines: [{ id: 'starter', kind: 'tier', name: 'Essential', unit: 'project', qty: 1, unitPrice: 15000, lineTotal: 15000, billing: 'one-time' }], oneTimeTotal: 15000, monthlyTotal: 0, catalogVersion: 1, contact: { name: 'Kim', email: 'kim@example.com' }, status: 'converted', ...o } as object) as unknown as Promise<{ _id: import('mongoose').Types.ObjectId }>;
const bill = (quoteId: import('mongoose').Types.ObjectId, stage: 'deposit' | 'design' | 'final', o: object = {}) => Invoice.create({ number: `HX-${++n}`, clerkUserId: 'kim', clientName: 'Kim', clientEmail: 'kim@example.com', currency: 'JMD', quoteId, stage, lineItems: [{ description: 'x', quantity: 1, unitAmount: 100 }], total: 100, status: 'paid', paidAt: NOW, ...o } as object) as unknown as Promise<{ _id: import('mongoose').Types.ObjectId }>;
const paidInFull = async (email = 'kim@example.com') => { const q = await quote({ contact: { name: 'Kim', email } }); for (const s of ['deposit', 'design', 'final'] as const) await bill(q._id, s); return q; };
const plan = (description: string, unitAmount: number, o: object = {}) => Retainer.create({ clientId: 'ann', clientName: 'Ann', clientEmail: 'ann@example.com', title: 'Site: monthly', lines: [{ description, quantity: 1, unitAmount, plan: true }], dayOfMonth: 12, status: 'active', nextRunAt: later(2), ...o });
const only = async () => (await Referral.findOne())!;
const run = (now = NOW) => referralRewards.run(now);
const monthly = () => Invoice.find({ retainerId: { $exists: true } }).sort({ period: 1 });

describe('the link', () => {
  it('is one per client, the same every time, and works for a past client', async () => {
    const a = await link(); expect(a).toMatch(/\/r\/[A-HJ-NP-Z2-9]{8}$/); expect(await link()).toBe(a); expect(await ReferralLink.countDocuments()).toBe(1);
  });
  it('isn’t for someone who only asked', async () => {
    await referrer('new', 'requested'); expect(await link('new')).toBeNull(); expect(await link('stranger')).toBeNull();
  });
  it('is only for the owner and admins', async () => {
    await request(app).get('/api/referrals').set(as('m', { ownerId: 'ann', orgRole: 'member' })).expect(403);
    expect((await request(app).get('/api/referrals').set(as('m', { ownerId: 'ann', orgRole: 'member', teamAdmin: true })).expect(200)).body.data.link).toBe(await link());
    await request(app).get('/api/referrals').set(staff).expect(403);
  });
  it('can be checked by anyone, and says nothing about whose it is', async () => {
    const r = await request(app).get(`/api/referrals/check/${(await code()).toLowerCase()}`).expect(200);
    expect(r.body).toEqual({ data: { valid: true } });
    expect((await request(app).get('/api/referrals/check/NOPE').expect(200)).body).toEqual({ data: { valid: false } });
  });
  it('starts switched off, and off stops new introductions but not a reward under way', async () => {
    const c = await code(); await enquire(); await paidInFull();
    await mongoose.connection.collection('flags').deleteMany({}); forgetFlags();
    expect(await link()).toBeNull();
    expect((await request(app).get(`/api/referrals/check/${c}`)).body.data.valid).toBe(false);
    await enquire('lee@example.com', c); expect(await Referral.countDocuments()).toBe(1);
    await run(); expect((await only()).status).toBe('given');
  });
});

describe('introducing someone', () => {
  it('is recorded from the contact form, once, for the first person', async () => {
    await enquire().then((r) => expect(r.status).toBe(201));
    await referrer('bob'); await enquire('KIM@example.com', await code('bob')).then((r) => expect(r.status).toBe(201));
    expect(await Referral.find().lean()).toMatchObject([{ referrer: 'ann', via: 'link', email: 'kim@example.com', status: 'introduced' }]);
  });
  it('never stops an enquiry, whatever the code', async () => {
    for (const ref of ['wrong', 'AAAAAAAA', '']) expect((await enquire(`x${++n}@example.com`, ref)).status).toBe(201);
    expect((await request(app).post('/api/inquiries').set('x-forwarded-for', '10.1.1.1').send({ name: 'Kim Lee', email: 'q@example.com', message: 'I would like a new website please.', consent: true, ref: { a: 1 } })).status).toBe(201);
    expect(await Referral.countDocuments()).toBe(0);
  });
  it('counts by signing up, without saying why when it doesn’t', async () => {
    const c = await code(), claim = (id: string) => request(app).post('/api/referrals/claim').set(as(id)).send({ code: c }).expect(200).then((r) => r.body.data);
    expect(await claim('kim')).toEqual({ counted: true }); expect(await claim('kim')).toEqual({ counted: false }); expect(await claim('ann')).toEqual({ counted: false });
    expect(await only()).toMatchObject({ account: 'kim', email: 'kim@example.com' });
  });
  it.each([
    ['themselves', async () => enquire('ann@example.com')],
    ['their own organization', async () => { await Membership.create({ memberId: 'kim', ownerId: 'ann', email: 'kim@example.com' }); return enquire(); }],
    ['an existing client', async () => { await quote({ status: 'accepted' }); return enquire(); }],
    ['someone banned', async () => { await Ban.create({ clerkUserId: 'kim', emailHashes: [hashEmail('kim@example.com')], by: 'x' }); return enquire(); }],
    ['anyone, by a banned client', async () => { const c = await code(); await Ban.create({ clerkUserId: 'ann', emailHashes: [], by: 'x' }); return enquire('kim@example.com', c); }],
  ])('doesn’t count %s', async (_who, go) => { await go(); expect(await Referral.countDocuments()).toBe(0); });
  it('can be recorded by staff, who are told why it doesn’t count', async () => {
    const add = (b: object) => request(app).post('/api/staff/referrals').set(staff).send(b);
    const made = await add({ referrerId: 'ann', name: 'Kim Lee', email: 'kim@example.com' }).expect(201);
    expect(made.body.data).toMatchObject({ referrerName: 'Name of ann', personName: 'Kim Lee', status: 'introduced', via: 'staff' });
    expect((await add({ referrerId: 'ann', email: 'kim@example.com' }).expect(409)).body.error.code).toBe('already_referred');
    expect((await add({ referrerId: 'ann', email: 'ann@example.com' }).expect(409)).body.error.code).toBe('self_referral');
    expect((await add({ referrerId: 'nobody', email: 'z@example.com' }).expect(409)).body.error.code).toBe('not_a_client');
    await add({ referrerId: 'ann' }).expect(422);
    await request(app).post('/api/staff/referrals').set(as('ann')).send({}).expect(403);
  });
  it('works for a lead with only a phone number, once staff convert it', async () => {
    const q = (await request(app).post('/api/staff/inquiries').set(staff).send({ name: 'Lee', phone: '876 555 0100', origin: 'referral' }).expect(201)).body.data;
    await request(app).post('/api/staff/referrals').set(staff).send({ referrerId: 'ann', inquiryId: q._id }).expect(201);
    const c = (await request(app).post(`/api/staff/inquiries/${q._id}/convert`).set(staff).send({}).expect(200)).body.meta.clientId;
    expect((await only()).account).toBe(c);
    const p = await quote({ clientId: c, contact: { name: 'Lee', email: 'lee@example.com' } }); await bill(p._id, 'final');
    await run(); expect((await only()).status).toBe('given');
  });
});

describe('from introduced to earned', () => {
  beforeEach(async () => { await enquire(); });
  it('goes on only when the last payment is in and can’t be undone', async () => {
    const step = async () => { await run(); return (await only()).status; };
    const q = await quote({ status: 'proposed' }); expect(await step()).toBe('introduced');
    await Quote.updateOne({ _id: q._id }, { status: 'accepted' }); expect(await step()).toBe('signed');
    await Quote.updateOne({ _id: q._id }, { status: 'converted' });
    await bill(q._id, 'deposit'); await bill(q._id, 'design'); expect(await step()).toBe('signed');
    const last = await bill(q._id, 'final', { status: 'issued', paidAt: undefined }); expect(await step()).toBe('signed');
    await Invoice.updateOne({ _id: last._id }, { status: 'paid', receiptDue: NOW }); expect(await step()).toBe('signed');
    await Invoice.updateOne({ _id: last._id }, { $unset: { receiptDue: 1 } }); await plan('Care care plan', 250000); expect(await step()).toBe('earned');
    expect(await Notification.countDocuments({ clerkUserId: 'ann', title: 'Someone you introduced has signed' })).toBe(1);
  });
  it('isn’t earned when the last payment was cancelled, until staff say it was paid', async () => {
    const q = await quote(); await bill(q._id, 'deposit'); await bill(q._id, 'final', { status: 'void' });
    await run(); const r = await only(); expect(r.status).toBe('signed');
    await request(app).post(`/api/staff/referrals/${r.id}/earned`).set(staff).expect(200);
    await run(); expect((await only()).status).toBe('given');
    await request(app).post(`/api/staff/referrals/${r.id}/earned`).set(staff).expect(409);
  });
  it('closes when refunded or cancelled before it was given, and gives nothing', async () => {
    await plan('Grow care plan', 350000); const q = await paidInFull(); await run(); expect((await only()).status).toBe('earned');
    await Invoice.updateOne({ quoteId: q._id, stage: 'final' }, { status: 'refunded' });
    await retainerInvoices.run(later(3));
    expect((await only()).status).toBe('closed'); expect((await monthly())[0]).toMatchObject({ total: 350000, status: 'draft' });
  });
  it('closes when declined, and comes back if they accept another', async () => {
    await quote({ status: 'declined' }); await run(); expect((await only()).status).toBe('closed');
    await paidInFull(); await run(); expect((await only()).status).toBe('given');
  });
  it('gives one month for one project, even when the person is on record under two addresses', async () => {
    await referrer('bob'); await request(app).post('/api/referrals/claim').set(as('kim2')).send({ code: await code('bob') }).expect(200);
    expect(await Referral.countDocuments()).toBe(2);
    const q = await quote({ clerkUserId: 'kim2' }); for (const s of ['deposit', 'final'] as const) await bill(q._id, s);
    await run(); await run(); expect(await Referral.countDocuments({ status: 'given' })).toBe(1); expect((await Referral.findOne({ status: 'given' }))!.referrer).toBe('ann');
  });
  it('can be closed by staff with a reason, and stays closed', async () => {
    const r = await only(); await request(app).post(`/api/staff/referrals/${r.id}/close`).set(staff).send({}).expect(422);
    await request(app).post(`/api/staff/referrals/${r.id}/close`).set(staff).send({ reason: 'Same business' }).expect(200);
    await paidInFull(); await run(); expect((await only()).status).toBe('closed');
  });
});

describe('the free month, without a plan', () => {
  beforeEach(async () => { await enquire(); await paidInFull(); });
  it('is 30 days of Care, once, never billed', async () => {
    await run(); await run(); await run(later(40));
    expect(await only()).toMatchObject({ status: 'given', reward: { plan: 'Care', value: 250000, until: later(30) } });
    expect(await Task.find().lean()).toMatchObject([{ clientId: 'ann', dueAt: later(30) }]);
    expect(await monthly()).toHaveLength(0); expect(await Notification.countDocuments({ clerkUserId: 'ann', title: 'Your free month is here' })).toBe(1);
  });
  it('waits until their site is live', async () => {
    await Project.updateMany({ clerkUserId: 'ann' }, { status: 'build' }); await run(); expect((await only()).status).toBe('earned');
    await Project.updateMany({ clerkUserId: 'ann' }, { status: 'launched' }); await run(); expect((await only()).status).toBe('given');
  });
  it('waits for a plan about to start, but not for ever', async () => {
    await plan('Grow care plan', 350000, { status: 'paused', nextRunAt: undefined });
    await run(); expect((await only()).status).toBe('earned');
    await run(later(15)); expect((await only()).reward).toMatchObject({ plan: 'Care' });
  });
  it('is announced until the client closes the pop-up, and only they can', async () => {
    await run(); const id = (await only()).id, unseen = async () => (await request(app).get('/api/referrals').set(as('ann'))).body.data.referrals[0].reward.unseen;
    expect(await unseen()).toBe(true);
    await request(app).post(`/api/referrals/${id}/seen`).set(as('bob')).send({}).expect(204); expect(await unseen()).toBe(true);
    await request(app).post(`/api/referrals/${id}/seen`).set(as('ann')).send({}).expect(204); expect(await unseen()).toBeUndefined();
  });
  it('comes one month after another', async () => {
    await enquire('lee@example.com'); await paidInFull('lee@example.com');
    await run(); expect(await Referral.countDocuments({ status: 'given' })).toBe(1);
    await run(later(29)); expect(await Referral.countDocuments({ status: 'given' })).toBe(1);
    await run(later(31)); expect(await Referral.countDocuments({ status: 'given' })).toBe(2);
  });
});

describe('the free month, on a plan', () => {
  beforeEach(async () => { await enquire(); await paidInFull(); });
  it.each([['Care', 250000], ['Grow', 350000], ['Partner', 850000]])('is a month of %s: settled, with nothing sent about money', async (name, price) => {
    await plan(`${name} care plan`, price); await run();
    await retainerInvoices.run(later(3)); await retainerInvoices.run(later(3));
    const [inv, ...more] = await monthly(); expect(more).toHaveLength(0);
    expect(inv).toMatchObject({ total: 0, status: 'paid', period: '2027-02' }); expect(inv!.receiptDue).toBeUndefined();
    expect(inv!.lineItems[0]!.description).toBe(`${name} care plan (February 2027): free month, thank you for your referral`);
    expect(await only()).toMatchObject({ status: 'given', reward: { plan: name, value: price, invoiceId: inv!.id } });
    expect(await Notification.findOne({ clerkUserId: 'ann', title: 'Your free month is here' }).lean()).toMatchObject({ body: `Your free month of ${name} is February 2027. You won’t be charged for it.`, url: '/portal/refer' });
    await paymentReceipts.run(later(20)); await invoiceReminders.run(later(20));
    expect(await EmailLog.countDocuments({ dedupeKey: { $regex: inv!.id } })).toBe(0);
    await retainerInvoices.run(later(32)); expect((await monthly())[1]).toMatchObject({ total: price, status: 'draft', period: '2027-03' });
  });
  it('leaves hosting and add-ons to pay', async () => {
    await plan('x', 1, { lines: [{ description: 'Hosting', quantity: 1, unitAmount: 100000 }, { description: 'Grow care plan', quantity: 1, unitAmount: 350000 }] }); // from before plans were marked
    await run(); await retainerInvoices.run(later(3));
    expect((await monthly())[0]).toMatchObject({ total: 100000, status: 'draft' });
  });
  it('gives two introductions two months', async () => {
    await enquire('lee@example.com'); await paidInFull('lee@example.com'); await plan('Grow care plan', 350000); await run();
    for (const d of [3, 32, 61]) await retainerInvoices.run(later(d));
    expect((await monthly()).map((i) => i.total)).toEqual([0, 0, 350000]);
  });
  it('comes back when its invoice is cancelled', async () => {
    await plan('x', 1, { lines: [{ description: 'Hosting', quantity: 1, unitAmount: 100000 }, { description: 'Grow care plan', quantity: 1, unitAmount: 350000 }] });
    await run(); await retainerInvoices.run(later(3));
    await request(app).post(`/api/invoices/${(await monthly())[0]!.id}/void`).set(staff).expect(200);
    expect(await only()).toMatchObject({ status: 'earned' }); expect((await only()).reward).toBeUndefined();
    await retainerInvoices.run(later(32)); expect((await monthly())[1]!.total).toBe(100000);
  });
  it('finishes a run that stopped half way without a second month', async () => {
    const p = await plan('Grow care plan', 350000); await run();
    await R.takeFreeMonth({ id: p.id, clientId: 'ann', lines: p.lines }, '2027-02', later(3)); // stopped before the invoice was made
    await retainerInvoices.run(later(3)); expect((await monthly())[0]!.total).toBe(0); expect(await Referral.countDocuments({ status: 'given' })).toBe(1);
  });
  it('asks staff which line is the plan rather than guessing', async () => {
    const p = await plan('x', 1, { lines: [{ description: 'Monthly service', quantity: 1, unitAmount: 300000 }, { description: 'Hosting', quantity: 1, unitAmount: 100000 }] });
    await run(); await run(); const r = await only(); expect(r.status).toBe('earned');
    const seen = (await request(app).get('/api/staff/referrals').set(staff).expect(200)).body.data.referrals[0];
    expect(seen.choose).toHaveLength(2);
    await request(app).post(`/api/staff/referrals/${r.id}/plan`).set(staff).send({ retainerId: p.id, line: 0 }).expect(200);
    // An app version that doesn't know about the mark edits the plan: it stays.
    await request(app).patch(`/api/staff/retainers/${p.id}`).set(staff).send({ lines: [{ description: 'Hosting', quantity: 1, unitAmount: 90000 }, { description: 'Monthly service', quantity: 1, unitAmount: 300000 }] }).expect(200);
    await retainerInvoices.run(later(3)); expect((await monthly())[0]!.total).toBe(90000);
  });
  it('is a month of Care when staff say none of it is a plan', async () => {
    await plan('Hosting', 100000, { lines: [{ description: 'Hosting', quantity: 1, unitAmount: 100000 }] }); await run();
    await request(app).post(`/api/staff/referrals/${(await only()).id}/plan`).set(staff).send({}).expect(200);
    await run(); expect((await only()).reward).toMatchObject({ plan: 'Care' });
  });
});

describe('privacy and moving records', () => {
  it('never tells the client who they introduced', async () => {
    await enquire(); await paidInFull(); await run();
    const r = await request(app).get('/api/referrals').set(as('ann')).expect(200);
    expect(r.body.data.referrals).toHaveLength(1);
    expect(Object.keys(r.body.data.referrals[0]).sort()).toEqual(['at', 'id', 'reward', 'status']);
    expect(JSON.stringify(r.body)).not.toMatch(/kim/i);
    expect(JSON.stringify(await Notification.find({ clerkUserId: 'ann' }).lean())).not.toMatch(/kim/i);
    const { collect } = await import('../services/dataExport.js');
    expect(JSON.stringify(await collect({ principal: { clerkUserId: 'ann', role: 'client' }, query: {} } as never))).not.toMatch(/kim/i);
  });
  it('follow a client who gets an account', async () => {
    const c = await Client.create({ name: 'Dee', email: 'dee@example.com', createdBy: 'x' }), id = `local_${c.id}`; await referrer(id);
    const theirs = (await request(app).get(`/api/staff/referrals?clientId=${id}`).set(staff).expect(200)).body.data.link as string;
    await enquire('kim@example.com', theirs.split('/').pop());
    await request(app).post(`/api/staff/clients/${id}/link`).set(staff).send({ clerkUserId: 'dee' }).expect(200);
    expect(await link('dee')).toBe(theirs); expect((await only()).referrer).toBe('dee');
  });
  it('keep the first introduction when two records of one person meet', async () => {
    await Referral.create([{ referrer: 'ann', via: 'staff', account: 'local_1', createdAt: later(-9) }, { referrer: 'bob', via: 'link', account: 'kim', createdAt: later(-1) }]);
    await R.moveReferrals('local_1', 'kim');
    expect(await Referral.find().lean()).toMatchObject([{ referrer: 'ann', account: 'kim' }]);
  });
  it('go when the client deletes their account', async () => {
    await enquire(); await link(); const { forgetUser } = await import('../services/accounts.js'); await forgetUser('ann');
    expect(await ReferralLink.countDocuments()).toBe(0); expect((await only()).status).toBe('closed');
  });
});

describe('the rules in the Terms', () => {
  const state = async () => { await run(); return (await only()).status; };
  const close = async (reason = 'Not genuine') => request(app).post(`/api/staff/referrals/${(await only()).id}/close`).set(staff).send({ reason }).expect(200);
  it('a project under J$15,000 earns nothing, and a later one that is big enough does', async () => {
    await enquire(); const small = await quote({ oneTimeTotal: 14999 }); await bill(small._id, 'final'); expect(await state()).toBe('introduced');
    await paidInFull(); expect(await state()).toBe('given');
  });
  it('a discount doesn’t take a project below the minimum', async () => {
    await enquire(); const line = { id: 'starter', kind: 'tier', name: 'Pure', unit: 'project', qty: 1, unitPrice: 20000, lineTotal: 20000, billing: 'one-time' };
    const v = (n: number, oneTimeTotal: number, discount: number) => ({ n, tierId: 'starter', lines: [line], oneTimeTotal, discount, monthlyTotal: 0, catalogVersion: 1 });
    const q = await quote({ oneTimeTotal: 14000, versions: [v(1, 14000, 6000), v(2, 9000, 0)], acceptedVersion: 1, currentVersion: 1 }); await bill(q._id, 'final');
    expect(await state()).toBe('given');
  });
  it('one they turned down before they were introduced doesn’t close it', async () => {
    const q = await quote({ status: 'declined' }); await mongoose.connection.collection('quotes').updateOne({ _id: q._id }, { $set: { updatedAt: new Date('2026-06-01') } });
    await enquire(); expect(await state()).toBe('introduced');
  });
  it('a false claim that staff closed doesn’t block whoever really introduced them', async () => {
    await enquire(); await close(); await referrer('bob'); await enquire('kim@example.com', await code('bob'));
    expect(await Referral.find({ status: 'introduced' }).lean()).toMatchObject([{ referrer: 'bob', email: 'kim@example.com' }]);
    await paidInFull(); await run(); expect(await Referral.find({ status: 'given' }).lean()).toMatchObject([{ referrer: 'bob' }]);
    expect((await Referral.findOne({ referrer: 'ann' }))!.status).toBe('closed');
  });
  it('one that closed by itself still belongs to the first person', async () => {
    await enquire(); await quote({ status: 'declined' }); expect(await state()).toBe('closed');
    await referrer('bob'); await enquire('kim@example.com', await code('bob')); expect(await Referral.countDocuments()).toBe(1);
  });
  it('someone who has joined the client’s organization by the time they have paid earns nothing', async () => {
    await enquire(); const q = await paidInFull(); await Quote.updateOne({ _id: q._id }, { clerkUserId: 'kim' });
    await Membership.create({ memberId: 'kim', ownerId: 'ann', email: 'other@example.com' });
    expect(await state()).toBe('closed'); expect((await only()).closedReason).toMatch(/same person or organization/i);
  });
  it('a link stops when the client’s only project is cancelled', async () => {
    const c = await code(); await Project.updateOne({ clerkUserId: 'ann' }, { status: 'cancelled' });
    expect((await request(app).get(`/api/referrals/check/${c}`)).body.data.valid).toBe(false); await enquire('kim@example.com', c); expect(await Referral.countDocuments()).toBe(0);
  });
  it('a drafted invoice keeps its free month', async () => {
    await enquire(); await paidInFull(); await Retainer.create({ clientId: 'ann', clientName: 'Ann', clientEmail: 'ann@example.com', title: 'm', lines: [{ description: 'Grow care plan', quantity: 1, unitAmount: 350000, plan: true }, { description: 'Hosting', quantity: 1, unitAmount: 100000 }], dayOfMonth: 12, status: 'active', nextRunAt: later(2) });
    await run(); await retainerInvoices.run(later(3)); const inv = (await monthly())[0]!, lines = inv.lineItems.map((l) => ({ description: l.description, quantity: l.quantity, unitAmount: l.unitAmount }));
    const edit = (lineItems: object[]) => request(app).patch(`/api/invoices/${inv.id}`).set(staff).send({ lineItems });
    expect((await edit([{ ...lines[0]!, unitAmount: 350000 }, lines[1]!]).expect(409)).body.error.code).toBe('free_month');
    await edit([lines[1]!]).expect(409); await edit([lines[0]!, { ...lines[1]!, unitAmount: 120000 }]).expect(200);
  });
  it('someone who objects isn’t reported on, but the free month still arrives', async () => {
    await enquire(); const id = (await only()).id, quiet = (on: boolean) => request(app).post(`/api/staff/referrals/${id}/quiet`).set(staff).send({ on });
    const seen = async () => (await request(app).get('/api/referrals').set(as('ann'))).body.data.referrals[0].status;
    await request(app).post(`/api/staff/referrals/${id}/quiet`).set(as('ann')).send({ on: true }).expect(403);
    await quiet(true).expect(200); const q = await quote({ status: 'accepted' }); expect(await state()).toBe('signed'); expect(await seen()).toBe('introduced');
    expect(await Notification.countDocuments({ clerkUserId: 'ann' })).toBe(0);
    await quiet(false).expect(200); expect(await seen()).toBe('signed'); await quiet(true).expect(200);
    await Quote.updateOne({ _id: q._id }, { status: 'converted' }); await bill(q._id, 'final'); expect(await state()).toBe('given'); expect(await seen()).toBe('given');
  });
  it('can’t be switched on before the Terms that explain them are in force', async () => {
    await setFlag('referrals', false, undefined, 'x'); const { referralTermsInForce, inForce } = await import('../services/legal.js');
    const next = { '3.1': { effective: '2026-12-26' }, '3.2': { effective: '2027-01-15' }, '3.3': { effective: '2027-02-01' } }, at = (d: string) => new Date(`${d}T12:00:00-05:00`);
    expect(inForce(at('2026-12-28'), next)).toBe('3.1'); expect(inForce(at('2027-01-15'), next)).toBe('3.2'); expect(referralTermsInForce(at('2027-01-31'), next)).toBe(false);
    expect(referralTermsInForce(new Date('2027-02-01T04:59:00Z'), next)).toBe(false); expect(referralTermsInForce(new Date('2027-02-01T05:01:00Z'), next)).toBe(true);
    const on = await request(app).patch('/api/staff/flags/referrals').set(staff).send({ on: true });
    expect(on.status).toBe(referralTermsInForce() ? 200 : 409);
  });
  it('introductions are kept no longer than the Privacy Policy says', async () => {
    const at = (m: number) => { const d = new Date(NOW); d.setUTCMonth(d.getUTCMonth() - m); return d; };
    await mongoose.connection.collection('referrals').insertMany([
      { referrer: 'ann', via: 'staff', email: 'a@example.com', status: 'introduced', createdAt: at(13) }, { referrer: 'ann', via: 'staff', email: 'b@example.com', status: 'introduced', createdAt: at(11) },
      { referrer: 'ann', via: 'staff', email: 'c@example.com', status: 'signed', createdAt: at(30) }, { referrer: 'ann', via: 'staff', email: 'd@example.com', status: 'closed', createdAt: at(30), closedAt: at(25) },
      { referrer: 'ann', via: 'staff', email: 'e@example.com', name: 'Eve', status: 'given', createdAt: at(30), givenAt: at(25), reward: { plan: 'Care', value: 250000 } },
    ]);
    expect(await leadCleanup.run(NOW)).toBe('enquiries 0, introductions 3'); expect(await leadCleanup.run(NOW)).toBe('');
    expect((await Referral.find().lean()).map((r) => r.email ?? r.status).sort()).toEqual(['b@example.com', 'c@example.com', 'given']);
    expect(await Referral.findOne({ status: 'given' }).lean()).not.toHaveProperty('name');
  });
  it('someone introduced can read that they were, but not by whom', async () => {
    await request(app).post('/api/referrals/claim').set(as('kim')).send({ code: await code() }).expect(200);
    const { collect } = await import('../services/dataExport.js'), text = JSON.stringify(await collect({ principal: { clerkUserId: 'kim', role: 'client' }, query: {} } as never));
    expect(text).toMatch(/A client introduced you/); expect(text).not.toMatch(/\bann\b/i);
  });
});

describe('leads', () => {
  const add = (b: object, q = '') => request(app).post(`/api/staff/inquiries${q}`).set(staff).send({ name: 'Lee', phone: '876 555 0100', origin: 'contacted_us', ...b });
  const patch = (id: string, b: object) => request(app).patch(`/api/staff/inquiries/${id}`).set(staff).send(b);
  it('are added by hand, and older app versions only see the form’s', async () => {
    await enquire('kim@example.com', 'none'); await add({}).expect(201);
    const list = async (q = '') => (await request(app).get(`/api/staff/inquiries${q}`).set(staff).expect(200)).body.data.map((i: any) => i.name);
    expect(await list()).toEqual(['Kim Lee']); expect((await list('?all=1')).sort()).toEqual(['Kim Lee', 'Lee']);
    await request(app).post('/api/staff/inquiries').set(as('ann')).send({}).expect(403);
  });
  it('still show ones from before leads had an origin', async () => {
    await mongoose.connection.collection('inquiries').insertOne({ name: 'Old', email: 'o@example.com', message: 'm', consent: true, status: 'new', createdAt: new Date() });
    expect((await request(app).get('/api/staff/inquiries').set(staff)).body.data).toHaveLength(1);
    const id = String((await Inquiry.findOne())!._id); await patch(id, { status: 'replied' }).expect(200);
  });
  it('need a way to reach them, and a partner’s name', async () => {
    expect((await add({ phone: undefined })).status).toBe(422); await add({ origin: 'partner' }).expect(422); await add({ origin: 'outreach' }).expect(422); await add({ origin: 'partner', partnerName: 'Print shop' }).expect(201);
  });
  it('warn about someone we have, and refuse someone banned', async () => {
    await add({}).expect(201); expect((await add({}).expect(409)).body.error.code).toBe('duplicate'); await add({}, '?anyway=1').expect(201);
    await Ban.create({ clerkUserId: 'z', emailHashes: [hashEmail('z@example.com')], by: 'x' }); await add({ email: 'z@example.com', phone: '1' }, '?anyway=1').expect(409);
  });
  it('remind once for each follow-up date', async () => {
    const id = (await add({ followUpAt: later(-1) }).expect(201)).body.data._id;
    expect(await leadReminders.run(NOW)).toBe('reminded 1'); expect(await leadReminders.run(NOW)).toBe('');
    await patch(id, { followUpAt: later(1) }).expect(200); expect(await leadReminders.run(NOW)).toBe(''); expect(await leadReminders.run(later(2))).toBe('reminded 1');
    const again = (await patch(id, { followUpAt: later(3) })).body.data; expect(again.followedUpAt).toBeUndefined();
    const closed = (await patch(id, { status: 'archived', lostReason: 'Too expensive' }).expect(200)).body.data; expect(closed).toMatchObject({ lostReason: 'Too expensive' }); expect(closed.followUpAt).toBeUndefined();
    expect(await leadReminders.run(later(9))).toBe('');
  });
  it('list the follow-ups for today', async () => {
    await add({ followUpAt: new Date() }); await add({ name: 'Far', phone: '2', followUpAt: new Date(Date.now() + 5 * DAY) });
    expect((await request(app).get('/api/staff/inquiries/due').set(staff).expect(200)).body.data.map((i: any) => i.name)).toEqual(['Lee']);
  });
  it('are deleted after 12 months unless they became clients', async () => {
    const at = later(-370), old = (o: object) => ({ name: 'A', email: 'a@example.com', message: 'm', consent: true, createdAt: at, updatedAt: at, status: 'new', ...o });
    await mongoose.connection.collection('inquiries').insertMany([old({}), old({ status: 'archived' }), old({ status: 'converted', name: 'Won' }), old({ name: 'Client', clerkUserId: 'ann' }), old({ name: 'Recent', createdAt: later(-300) })]);
    expect(await leadCleanup.run(NOW)).toBe('enquiries 2, introductions 0'); expect((await Inquiry.find()).map((q) => q.name).sort()).toEqual(['Client', 'Recent', 'Won']);
  });
  it('are counted by where they came from', async () => {
    await add({ origin: 'partner', partnerName: 'Print shop' }); await enquire(); await paidInFull(); await run();
    const d = (await request(app).get('/api/staff/reports/summary').set(staff).expect(200)).body.data;
    expect(d.leads).toEqual(expect.arrayContaining([{ origin: 'form', count: 1, won: 0 }, { origin: 'partner', count: 1, won: 0 }])); expect(d.partners).toEqual([{ name: 'Print shop', count: 1, won: 0 }]);
    expect(d.freeMonths).toEqual({ total: 250000, count: 1 }); expect(d.enquiries).toHaveLength(1);
  });
  it('leave nothing behind that says who wrote', async () => {
    await enquire('kim@example.com', 'none'); const q = (await Inquiry.findOne())!, { AuditEvent } = await import('../models/Admin.js');
    await patch(q.id, { status: 'replied' }).expect(200); await mongoose.connection.collection('inquiries').updateOne({ _id: q._id }, { $set: { createdAt: later(-400) } });
    expect(await Notification.countDocuments({ url: `/(app)/enquiry/${q.id}` })).toBe(1);
    await leadCleanup.run(NOW);
    expect(await Inquiry.countDocuments()).toBe(0); expect(await Notification.countDocuments({ url: `/(app)/enquiry/${q.id}` })).toBe(0); expect(await EmailLog.countDocuments({ dedupeKey: new RegExp(q.id) })).toBe(0);
    expect((await AuditEvent.find({ entityId: q.id }).lean()).map((e) => e.summary)).toEqual(['Details removed']);
  });
  it('go, or lose their details, when the person deletes their account', async () => {
    const at = new Date(), row = (o: object) => ({ name: 'Kim Lee', email: 'kim@example.com', phone: '1', message: 'hello', consent: true, createdAt: at, status: 'new', ...o });
    await Client.create({ name: 'Kim', email: 'kim@example.com', linkedTo: 'kim', createdBy: 'x' });
    await mongoose.connection.collection('inquiries').insertMany([row({}), row({ clerkUserId: 'kim', email: 'k2@example.com', status: 'converted' }), row({ email: 'other@example.com', name: 'Other' })]);
    const { forgetUser } = await import('../services/accounts.js'); await forgetUser('kim');
    const left = await Inquiry.find().sort({ name: 1 }).lean(); expect(left.map((q) => q.name)).toEqual(['Account deleted', 'Other']);
    expect(JSON.stringify(left[0])).not.toMatch(/k2@|hello|phone/);
  });
  it('from a client or partner say whether the person agreed to be contacted', async () => {
    expect((await add({ origin: 'partner', partnerName: 'P', consent: true }).expect(201)).body.data.consent).toBe(true);
    expect((await add({ origin: 'partner', partnerName: 'P', phone: '2' }).expect(201)).body.data.consent).toBeUndefined(); // app versions from before
  });
});
