import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { priceQuote } from '../catalog/index.js';
import { Membership } from '../models/Team.js';

// The catalogue imports the app's error module, which validates the environment on load.
vi.hoisted(() => { process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/hectyk-test'; });

// Principal comes from headers, standing in for a verified Clerk session. Role is never read from a request body.
vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  // x-test-owner stands in for a Membership row: the caller is a team member of that account.
  const principal = (req: any) => (req.header('x-test-user') ? { clerkUserId: req.header('x-test-user'), role: req.header('x-test-role') ?? 'client', ...(req.header('x-test-owner') ? { ownerId: req.header('x-test-owner'), orgRole: 'member', canBill: req.header('x-test-bill') === '1' } : { orgRole: 'owner' }) } : null);
  return {
    clerkConfigured: true,
    authenticate: (_q: unknown, _s: unknown, next: () => void) => next(),
    optionalAuth: (req: any, _s: unknown, next: () => void) => { req.principal = principal(req) ?? undefined; next(); },
    requireAuth: (req: any, _s: unknown, next: (e?: unknown) => void) => { const p = principal(req); if (!p) return next(unauthorized()); req.principal = p; next(); },
    canSeeInvoices: (p: any) => p?.orgRole !== 'member' || !!p.canBill,
    ownerOrStaff: (req: any, _s: unknown, next: (e?: unknown) => void) => (req.principal?.orgRole === 'member' && !req.principal.canBill ? next(forbidden()) : next()),
    requireRole: (...roles: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) => (roles.includes(req.principal?.role) ? next() : next(forbidden())),
  };
});
// The public inquiry route reads the optional signed-in user with Clerk's getAuth, which needs Clerk's middleware (mocked out here).
vi.mock('@clerk/express', async (orig) => ({ ...(await orig<object>()), getAuth: (req: any) => ({ userId: req.header('x-test-user') ?? null }) }));
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {},
  isOnboarded: async (id: string) => id === 'user_onboarded_elsewhere',
  getUserEmail: async (id: string) => `${id}@example.com`,
  describeUsers: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { id, name: id, email: `${id}@example.com` }])),
  searchUsers: async (q: string) => [{ id: 'user_found', name: q, email: 'found@example.com' }],
}));

let mongod: MongoMemoryServer;
let app: import('express').Express;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const alice = { 'x-test-user': 'user_alice' };
const bob = { 'x-test-user': 'user_bob' };
const ask = { name: 'Alice', email: 'alice@example.com', consent: true };

describe('priceQuote', () => {
  it('prices the tier and add-ons from the catalogue and splits recurring from one-time', () => {
    const r = priceQuote('growth', [{ id: 'page', qty: 2 }, { id: 'multilingual-setup', qty: 1 }, { id: 'multilingual-upkeep', qty: 2 }]);
    expect(r.oneTimeTotal).toBe(55000 + 3000 + 5000);
    expect(r.monthlyTotal).toBe(2000);
  });
  it.each([
    ['unknown tier', 'gold', []], ['unknown add-on', 'starter', [{ id: 'nope', qty: 1 }]],
    ['duplicate add-on', 'starter', [{ id: 'page', qty: 1 }, { id: 'page', qty: 1 }]],
    ['too many', 'starter', [{ id: 'handover-plus', qty: 2 }]], ['zero quantity', 'starter', [{ id: 'page', qty: 0 }]],
    ['missing dependency', 'starter', [{ id: 'extra-language', qty: 1 }]], ['empty custom quote', 'custom', []],
  ])('rejects %s', (_n, tier, items) => { expect(() => priceQuote(tier, items as never)).toThrow(); });
});

describe('quotes', () => {
  it('prices server-side and ignores prices sent by the browser', async () => {
    const r = await request(app).post('/api/quotes').send({ ...ask, tierId: 'starter', items: [{ id: 'page', qty: 2, unitPrice: 1, price: 1 }], total: 1 });
    expect(r.status).toBe(201);
    expect(r.body.data.oneTimeTotal).toBe(33000);
  });
  it('rejects invalid selections and missing consent', async () => {
    expect((await request(app).post('/api/quotes').send({ ...ask, tierId: 'starter', items: [{ id: 'extra-language', qty: 1 }] })).status).toBe(422);
    expect((await request(app).post('/api/quotes').send({ ...ask, consent: false, tierId: 'starter' })).status).toBe(422);
  });
  it('shows a client only their own quotes, and staff all of them', async () => {
    const mine = (await request(app).post('/api/quotes').set(alice).send({ ...ask, tierId: 'growth' })).body.data.id;
    const his = (await request(app).post('/api/quotes').set(bob).send({ ...ask, email: 'bob@example.com', tierId: 'growth' })).body.data.id;
    expect((await request(app).get(`/api/quotes/${mine}`).set(alice)).status).toBe(200);
    expect((await request(app).get(`/api/quotes/${mine}`).set(bob)).status).toBe(404);
    const ids = (await request(app).get('/api/quotes').set(alice)).body.data.map((q: any) => q._id);
    expect(ids).toContain(mine); expect(ids).not.toContain(his);
    expect((await request(app).get('/api/quotes').set(staff)).body.data.length).toBeGreaterThanOrEqual(2);
  });
  it('enforces status transitions and staff-only changes', async () => {
    const id = (await request(app).post('/api/quotes').set(alice).send({ ...ask, tierId: 'starter' })).body.data.id;
    expect((await request(app).patch(`/api/quotes/${id}/status`).set(alice).send({ status: 'accepted' })).status).toBe(403);
    expect((await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'accepted' })).status).toBe(409);
    expect((await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'proposed' })).status).toBe(200);
    expect((await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'accepted' })).status).toBe(200);
  });
  it('converts an accepted quote once into an invoice, a project and delivery items', async () => {
    const id = (await request(app).post('/api/quotes').set(alice).send({ ...ask, tierId: 'growth', items: [{ id: 'page', qty: 2 }, { id: 'multilingual-setup', qty: 1 }, { id: 'multilingual-upkeep', qty: 1 }] })).body.data.id;
    const convert = () => request(app).post(`/api/quotes/${id}/convert`).set(staff).send({ projectName: 'Alice site' });
    expect((await convert()).status).toBe(409); // not accepted yet
    await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'proposed' });
    await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'accepted' });
    expect((await request(app).post(`/api/quotes/${id}/convert`).set(alice).send({ projectName: 'x' })).status).toBe(403);
    const ok = await convert();
    expect(ok.status).toBe(201);
    expect(ok.body.data.deliveryItems).toBe(3);
    // The monthly add-on becomes a paused retainer instead of an invoice line.
    const ret = await request(app).get(`/api/staff/retainers/${ok.body.data.retainerId}`).set(staff);
    expect(ret.body.data.status).toBe('paused');
    expect(ret.body.data.clientId).toBe('user_alice');
    expect(ret.body.data.lines.map((l: { description: string }) => l.description)).toEqual(['Multilingual upkeep']);
    expect((await convert()).status).toBe(409); // never twice
    // Invoices hold minor units: 55,000 + 3,000 + 5,000 JMD = 6,300,000. Recurring is not invoiced.
    await request(app).post(`/api/invoices/${ok.body.data.invoiceId}/issue`).set(staff);
    const inv = await request(app).get(`/api/invoices/${ok.body.data.invoiceId}`).set(alice);
    expect(inv.body.data.total).toBe(6_300_000);
    expect(inv.body.data.status).toBe('issued');
  });
  it('stores a configurator quote with its answers, honours included allowances, and never double-submits', async () => {
    const body = { ...ask, tierId: 'growth', growthModule: 'bookings', items: [{ id: 'form', qty: 3 }, { id: 'booking', qty: 1 }], answers: { pages: 9, complexForms: true }, idempotencyKey: 'cfg-test-key-1' };
    const r = await request(app).post('/api/quotes').set(alice).send(body);
    expect(r.status).toBe(201);
    expect(r.body.data.oneTimeTotal).toBe(55000); // forms and booking are already in Momentum
    expect(r.body.data.estimateKind).toBe('from'); // complex forms need scoping
    const again = await request(app).post('/api/quotes').set(alice).send(body);
    expect(again.status).toBe(200);
    expect(again.body.data.id).toBe(r.body.data.id);
  });
  it('refuses a tier too small for the answers, and stale prices', async () => {
    expect((await request(app).post('/api/quotes').set(alice).send({ ...ask, tierId: 'starter', answers: { accounts: true } })).status).toBe(422);
    expect((await request(app).post('/api/quotes').send({ ...ask, tierId: 'growth', answers: { pages: 5 } })).status).toBe(401); // configurator needs a signed-in user
    const stale = await request(app).post('/api/quotes').send({ ...ask, tierId: 'starter', catalogVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('catalog_changed');
  });
  it('previews with issues instead of errors, and recommends from answers', async () => {
    const p = await request(app).post('/api/configurator/price').set(alice).send({ tierId: 'starter', items: [{ id: 'multilingual-setup', qty: 1 }] });
    expect(p.status).toBe(200);
    expect(p.body.data.issues[0].code).toBe('unavailable');
    const rec = await request(app).post('/api/configurator/recommend').set(alice).send({ answers: { pages: 10, languages: 2 } });
    expect((await request(app).post('/api/configurator/recommend').send({ answers: { pages: 10 } })).status).toBe(401);
    expect(rec.body.data.tierId).toBe('growth');
    expect((await request(app).post('/api/configurator/recommend').set(alice).send({ answers: { pages: 0 } })).status).toBe(422);
  });
  it('will not convert a quote that is not linked to an account', async () => {
    const id = (await request(app).post('/api/quotes').send({ ...ask, tierId: 'starter' })).body.data.id;
    await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'proposed' });
    await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'accepted' });
    expect((await request(app).post(`/api/quotes/${id}/convert`).set(staff).send({ projectName: 'x' })).status).toBe(422);
  });
});

describe('projects and delivery', () => {
  it('keeps projects private to their owner', async () => {
    expect((await request(app).post('/api/projects').set(alice).send({ clerkUserId: 'user_alice', name: 'x' })).status).toBe(403);
    const p = await request(app).post('/api/projects').set(staff).send({ clerkUserId: 'user_alice', name: 'Alice site' });
    expect(p.status).toBe(201);
    expect((await request(app).get(`/api/projects/${p.body.data._id}`).set(alice)).status).toBe(200);
    expect((await request(app).get(`/api/projects/${p.body.data._id}`).set(bob)).status).toBe(404);
    expect((await request(app).get('/api/projects').set(bob).query({ clientId: 'user_alice' })).body.data.every((x: any) => x.clerkUserId === 'user_bob')).toBe(true); // clientId is ignored for clients
    expect((await request(app).get('/api/projects/not-an-id').set(alice)).status).toBe(404);
  });
  it('lets staff move a delivery item and tells the client', async () => {
    const id = (await request(app).post('/api/quotes').set(bob).send({ ...ask, tierId: 'starter', items: [{ id: 'advanced-seo', qty: 1 }] })).body.data.id;
    await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'proposed' });
    await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'accepted' });
    await request(app).post(`/api/quotes/${id}/convert`).set(staff).send({ projectName: 'Bob site' });
    const item = (await request(app).get('/api/delivery').set(bob)).body.data[0];
    expect(item.status).toBe('awaiting_info');
    expect((await request(app).patch(`/api/delivery/${item._id}`).set(bob).send({ status: 'delivered' })).status).toBe(403);
    expect((await request(app).patch(`/api/delivery/${item._id}`).set(staff).send({ status: 'in_progress' })).body.data.status).toBe('in_progress');
    expect((await request(app).patch(`/api/delivery/${item._id}`).set(staff).send({ status: 'bogus' })).status).toBe(422);
    expect((await request(app).get('/api/notifications').set(bob)).body.data.some((n: any) => /in progress/.test(n.title))).toBe(true);
    expect((await request(app).get('/api/delivery').set(alice)).body.data.some((d: any) => d._id === item._id)).toBe(false);
  });
});

describe('onboarding', () => {
  it('saves progress, resumes it, and is final once completed', async () => {
    const c = { 'x-test-user': 'user_carol' };
    expect((await request(app).put('/api/onboarding').set(c).send({ step: 2, answers: { company: 'Carol Ltd' } })).status).toBe(200);
    const back = await request(app).get('/api/onboarding').set(c);
    expect(back.body.data.step).toBe(2);
    expect(back.body.data.answers.company).toBe('Carol Ltd');
    expect((await request(app).put('/api/onboarding').set(c).send({ step: 3, answers: { 'bad key!': 'x' } })).status).toBe(422);
    const early = await request(app).post('/api/onboarding/complete').set(c);
    expect(early.status).toBe(422);
    expect(early.body.error.code).toBe('incomplete');
    const full = { service: 'Website', org: 'Carol Ltd', desc: 'Villas', kind: 'New website', goals: 'More enquiries', meet: 'Online', contact: 'Carol', email: 'carol@example.com' };
    expect((await request(app).put('/api/onboarding').set(c).send({ step: 3, answers: full })).status).toBe(200);
    expect((await request(app).post('/api/onboarding/complete').set(c)).status).toBe(200);
    expect((await request(app).put('/api/onboarding').set(c).send({ step: 4, answers: {} })).status).toBe(409);
    expect((await request(app).get('/api/onboarding').set(bob)).body.data).toBeNull();
  });

  it('tells /api/me where an owner is with onboarding, and never prompts team members', async () => {
    const d = { 'x-test-user': 'user_omar' };
    expect((await request(app).get('/api/me').set(d)).body.data.onboarding).toBe('none');
    await request(app).put('/api/onboarding').set(d).send({ step: 1, answers: { org: 'Omar Co' } });
    expect((await request(app).get('/api/me').set(d)).body.data.onboarding).toBe('started');
    const full = { org: 'Omar Co', desc: 'Cafe', kind: 'New website', goals: 'Bookings', meet: 'Online' };
    await request(app).put('/api/onboarding').set(d).send({ step: 4, answers: full });
    expect((await request(app).post('/api/onboarding/complete').set(d)).status).toBe(200);
    expect((await request(app).get('/api/me').set(d)).body.data.onboarding).toBe('done');
    // Submitting twice (a second tab) says so plainly instead of "not found".
    const again = await request(app).post('/api/onboarding/complete').set(d);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('already_completed');
    const member = await request(app).get('/api/me').set({ 'x-test-user': 'user_dmember', 'x-test-owner': 'user_omar' });
    expect(member.body.data.onboarding).toBeUndefined();
    expect((await request(app).get('/api/me').set({ 'x-test-user': 'user_staffo', 'x-test-role': 'team' })).body.data.onboarding).toBeUndefined();
  });

  it("treats onboarding as done when the user's own record says so", async () => {
    expect((await request(app).get('/api/me').set({ 'x-test-user': 'user_onboarded_elsewhere' })).body.data.onboarding).toBe('done');
  });

  it('reports a database failure on save as an error, not as "already submitted"', async () => {
    const { Onboarding } = await import('../models/Work.js');
    const spy = vi.spyOn(Onboarding, 'findOneAndUpdate').mockImplementationOnce((() => Promise.reject(new Error('db down'))) as never);
    const res = await request(app).put('/api/onboarding').set({ 'x-test-user': 'user_eve2' }).send({ step: 1, answers: { org: 'Eve' } });
    spy.mockRestore();
    expect(res.status).toBe(500);
  });
});

describe('onboarding as the portal asks it now', () => {
  it('needs only the six questions; the project type and contact details are filled in by the server', async () => {
    const c = { 'x-test-user': 'user_erin' };
    const six = { org: 'Erin Ltd', desc: 'Guest houses', kind: 'New website', goals: 'More enquiries|Online bookings', targetDate: '2027-03-01', meet: 'Online' };
    await request(app).put('/api/onboarding').set(c).send({ step: 4, answers: six });
    const res = await request(app).post('/api/onboarding/complete').set(c);
    expect(res.status).toBe(200);
    expect(res.body.data.completedAt).toBeTruthy();
    expect(res.body.data.answers).toMatchObject({ ...six, service: 'Website', contact: 'user_erin', email: 'user_erin@example.com' });
    // The team hears about it and it is on the record.
    const { Notification } = await import('../models/Desk.js');
    const { AuditEvent } = await import('../models/Admin.js');
    expect(await Notification.findOne({ title: 'Onboarding submitted: Erin Ltd' })).toBeTruthy();
    expect(await AuditEvent.findOne({ action: 'onboarding.complete', summary: /Erin Ltd/ })).toBeTruthy();
    // Staff can read the answers; a client can't read someone else's.
    const read = await request(app).get('/api/staff/onboarding/user_erin').set(staff);
    expect(read.status).toBe(200);
    expect(read.body.data.answers.org).toBe('Erin Ltd');
    expect((await request(app).get('/api/staff/onboarding/user_erin').set(bob)).status).toBe(403);
    expect((await request(app).get('/api/staff/onboarding/user_nobody').set(staff)).status).toBe(404);
  });

  it('keeps what the client typed over account details', async () => {
    const c = { 'x-test-user': 'user_finn' };
    await request(app).put('/api/onboarding').set(c).send({ step: 4, answers: { org: 'Finn Co', desc: 'Boats', kind: 'Redesign', goals: 'Sell online', meet: 'Hybrid', contact: 'Finn Ray', email: 'finn@finn.co' } });
    const res = await request(app).post('/api/onboarding/complete').set(c);
    expect(res.body.data.answers).toMatchObject({ contact: 'Finn Ray', email: 'finn@finn.co' });
  });

  it('asks for the goal questions of the chosen service and for how to meet', async () => {
    const c = { 'x-test-user': 'user_gia' };
    await request(app).put('/api/onboarding').set(c).send({ step: 4, answers: { service: 'Strategy & consulting', org: 'Gia', desc: 'Retail', kind: 'New website', goals: 'More enquiries' } });
    const res = await request(app).post('/api/onboarding/complete').set(c);
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('Still needed: current challenges, business objectives, how you like to meet');
    await request(app).put('/api/onboarding').set(c).send({ step: 4, answers: { service: 'Strategy & consulting', org: 'Gia', desc: 'Retail', challenges: 'Slow site', objectives: 'Grow online', meet: 'In person', email: 'not-an-email' } });
    expect((await request(app).post('/api/onboarding/complete').set(c)).body.error.message).toBe('Still needed: a valid contact email');
  });
});

describe('project details (after onboarding)', () => {
  it('saves the later questions on their own, even after onboarding is submitted', async () => {
    const c = { 'x-test-user': 'user_dana' };
    expect((await request(app).get('/api/onboarding/details')).status).toBe(401);
    expect((await request(app).put('/api/onboarding/details').set(c).send({ answers: { colours: 'Green' } })).status).toBe(200);
    const full = { org: 'Dana Ltd', desc: 'Tours', kind: 'Redesign', goals: 'Online bookings', meet: 'Online' };
    await request(app).put('/api/onboarding').set(c).send({ step: 1, answers: full });
    expect((await request(app).post('/api/onboarding/complete').set(c)).status).toBe(200);
    expect((await request(app).put('/api/onboarding/details').set(c).send({ answers: { colours: 'Green and sand', site: 'https://dana.example' } })).status).toBe(200);
    const back = await request(app).get('/api/onboarding/details').set(c);
    expect(back.body.data.answers).toMatchObject({ colours: 'Green and sand', site: 'https://dana.example' });
    expect(back.body.data.onboardingAnswers.org).toBe('Dana Ltd');
    expect((await request(app).put('/api/onboarding/details').set(c).send({ answers: { 'bad key!': 'x' } })).status).toBe(422);
    expect((await request(app).get('/api/onboarding/details').set(bob)).body.data.answers).toEqual({});
  });
});

describe('project requests', () => {
  const brief = { name: 'Booking site', type: 'Website', goal: 'Let guests book villas online without calling us.', needs: ['Design', 'Development'], budget: '500k–1M', deadline: '2027-03-01' };
  it('lets a client ask for a project, shows it to them as requested, and keeps pitches from them', async () => {
    expect((await request(app).post('/api/projects/requests').send(brief)).status).toBe(401);
    const made = await request(app).post('/api/projects/requests').set(alice).send(brief);
    expect(made.status).toBe(201);
    expect(made.body.data).toMatchObject({ name: 'Booking site', status: 'requested', clerkUserId: 'user_alice', brief: { type: 'Website', budget: '500k–1M', deadline: '2027-03-01' } });
    const mine = (await request(app).get('/api/projects').set(alice)).body.data;
    expect(mine.map((p: { name: string }) => p.name)).toContain('Booking site');
    expect((await request(app).get(`/api/projects/${made.body.data._id}`).set(bob)).status).toBe(404);
    // The team sees it and accepts it.
    expect((await request(app).get('/api/projects?status=requested').set(staff)).body.data.some((p: { _id: string }) => p._id === made.body.data._id)).toBe(true);
    expect((await request(app).patch(`/api/projects/${made.body.data._id}`).set(staff).send({ status: 'onboarding' })).body.data.status).toBe('onboarding');
    // A pitch the team drafted for alice stays out of her list.
    const pitch = await request(app).post('/api/projects').set(staff).send({ clerkUserId: 'user_alice', name: 'Pitch only', status: 'pitch' });
    expect((await request(app).get('/api/projects').set(alice)).body.data.some((p: { name: string }) => p.name === 'Pitch only')).toBe(false);
    expect((await request(app).get(`/api/projects/${pitch.body.data._id}`).set(alice)).status).toBe(404);
  });
  it('caps the briefs waiting for the team at 10 per account', async () => {
    const carol = { 'x-test-user': 'user_carol' };
    for (let i = 0; i < 10; i++) expect((await request(app).post('/api/projects/requests').set(carol).send({ ...brief, name: `Brief ${i}` })).status).toBe(201);
    const over = await request(app).post('/api/projects/requests').set(carol).send(brief);
    expect(over.status).toBe(429);
    expect(over.body.error.code).toBe('too_many_requests');
  });
  it('refuses a brief that is too short, too long or of an unknown type', async () => {
    expect((await request(app).post('/api/projects/requests').set(alice).send({ ...brief, goal: 'short' })).status).toBe(422);
    expect((await request(app).post('/api/projects/requests').set(alice).send({ ...brief, goal: 'x'.repeat(2001) })).status).toBe(422);
    expect((await request(app).post('/api/projects/requests').set(alice).send({ ...brief, type: 'Spaceship' })).status).toBe(422);
  });
});

describe('preferences', () => {
  it('is empty until saved, saves a mascot and choices per person, and refuses anything unknown', async () => {
    expect((await request(app).get('/api/preferences')).status).toBe(401);
    expect((await request(app).get('/api/preferences').set(alice)).body.data).toBeNull();
    const saved = await request(app).put('/api/preferences').set(alice).send({ mascot: 'sol', theme: 'dark', text: 115, emails: { meetings: false } });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ mascot: 'sol', theme: 'dark', text: 115, motion: 'system' });
    expect(saved.body.data.emails).toMatchObject({ updates: true, meetings: false, invoices: true });
    // A later partial save changes only what it sends.
    const again = await request(app).put('/api/preferences').set(alice).send({ preferredName: 'Al' });
    expect(again.body.data).toMatchObject({ mascot: 'sol', preferredName: 'Al' });
    expect((await request(app).put('/api/preferences').set(alice).send({ mascot: 'dragon' })).status).toBe(422);
    expect((await request(app).put('/api/preferences').set(alice).send({ text: 200 })).status).toBe(422);
    expect((await request(app).get('/api/preferences').set(bob)).body.data).toBeNull();
  });

  it('remembers that the dashboard tour was finished or skipped', async () => {
    const first = await request(app).put('/api/preferences').set(alice).send({ theme: 'light' });
    expect(first.body.data.tourDone).toBe(false);
    await request(app).put('/api/preferences').set(alice).send({ tourDone: true }).expect(200);
    expect((await request(app).get('/api/preferences').set(alice)).body.data).toMatchObject({ tourDone: true, theme: 'light' });
    expect((await request(app).put('/api/preferences').set(alice).send({ tourDone: 'yes' })).status).toBe(422);
    await request(app).put('/api/preferences').set(alice).send({ cookiesSeen: true }).expect(200);
    expect((await request(app).get('/api/preferences').set(alice)).body.data).toMatchObject({ cookiesSeen: true, tourDone: true });
  });

  it('saves notification-bell choices on their own, and the bell honours them', async () => {
    const { pushNotification } = await import('../services/push.js');
    const { Notification } = await import('../models/Desk.js');
    const id = 'user_inbox';
    const who = { 'x-test-user': id };
    const saved = await request(app).put('/api/preferences').set(who).send({ inbox: { updates: false } });
    expect(saved.status).toBe(200);
    expect(saved.body.data.inbox).toMatchObject({ updates: false, meetings: true, invoices: true });
    expect(saved.body.data.emails).toMatchObject({ updates: true, meetings: true, invoices: true }); // email choices untouched
    expect((await request(app).put('/api/preferences').set(who).send({ inbox: { updates: 'no' } })).status).toBe(422);
    expect((await request(app).put('/api/preferences').set(who).send({ inbox: { chat: false } })).body.data.inbox).not.toHaveProperty('chat');

    await pushNotification(id, { title: 'Milestone complete' }, 'updates'); // switched off: not created
    await pushNotification(id, { title: 'Meeting confirmed' }, 'meetings'); // still on
    await pushNotification(id, { title: 'Invoice issued' }); // no category: always shown
    const titles = (await Notification.find({ clerkUserId: id }).lean()).map((n) => n.title).sort();
    expect(titles).toEqual(['Invoice issued', 'Meeting confirmed']);
  });
});

describe('support', () => {
  it('records requests under the verified identity and keeps them private', async () => {
    const t = await request(app).post('/api/support').set(alice).send({ subject: 'Logo missing', message: 'The logo does not show on mobile.', email: 'evil@example.com' });
    expect(t.status).toBe(201);
    expect(t.body.data.email).toBe('user_alice@example.com'); // the email in the body is ignored
    expect((await request(app).get('/api/support').set(bob)).body.data.some((x: any) => x._id === t.body.data._id)).toBe(false);
    expect((await request(app).post(`/api/support/${t.body.data._id}/resolve`).set(alice)).status).toBe(403);
    expect((await request(app).post(`/api/support/${t.body.data._id}/resolve`).set(staff)).status).toBe(200);
    expect((await request(app).post(`/api/support/${t.body.data._id}/resolve`).set(staff)).status).toBe(409);
  });
});

describe('notifications', () => {
  it("shows and marks only the caller's own", async () => {
    const list = (await request(app).get('/api/notifications').set(bob)).body;
    expect(list.meta.unread).toBeGreaterThan(0);
    const mineId = list.data[0]._id;
    expect((await request(app).post(`/api/notifications/${mineId}/read`).set(alice)).status).toBe(404);
    expect((await request(app).post(`/api/notifications/${mineId}/read`).set(bob)).status).toBe(200);
    expect((await request(app).post('/api/notifications/read-all').set(bob)).status).toBe(204);
    expect((await request(app).get('/api/notifications').set(bob)).body.meta.unread).toBe(0);
  });
});

describe('meetings', () => {
  it('lets a client request and cancel their own, and staff confirm', async () => {
    const m = (await request(app).post('/api/meetings').set(alice).send({ title: 'Kickoff call' })).body.data;
    expect((await request(app).post(`/api/meetings/${m._id}/cancel`).set(bob)).status).toBe(404);
    expect((await request(app).post(`/api/meetings/${m._id}/confirm`).set(alice).send({})).status).toBe(403);
    const future = new Date(Date.now() + 3 * 864e5).toISOString();
    expect((await request(app).post(`/api/meetings/${m._id}/confirm`).set(staff).send({ startsAt: new Date(Date.now() - 864e5).toISOString(), durationMinutes: 30, timezone: 'America/Jamaica' })).status).toBe(422);
    const ok = await request(app).post(`/api/meetings/${m._id}/confirm`).set(staff).send({ startsAt: future, durationMinutes: 30, timezone: 'America/Jamaica' });
    expect(ok.body.data.status).toBe('confirmed');
    expect((await request(app).post(`/api/meetings/${m._id}/cancel`).set(alice)).body.data.status).toBe('cancelled');
  });
});

describe('catalog', () => {
  it('is public and carries the prices the site shows', async () => {
    const r = await request(app).get('/api/catalog');
    expect(r.status).toBe(200);
    expect(r.body.data.addons.find((a: any) => a.id === 'page').price).toBe(1500);
  });
});

describe('handover', () => {
  const dan = { 'x-test-user': 'user_dan' };
  it('lets staff write it, shows it only to the owner, and lets the client tick only their own items', async () => {
    const proj = await request(app).post('/api/projects').set(staff).send({ clerkUserId: 'user_dan', name: 'Dan site' });
    const id = proj.body.data._id;
    const body = { liveUrl: 'https://dan.example', checklist: [{ title: 'DNS switched', owner: 'team' }, { title: 'Approve final copy', owner: 'client' }], guides: [{ title: 'Edit your site', url: 'https://hectyk.example/guide' }] };
    expect((await request(app).put(`/api/handover/${id}`).set(dan).send(body)).status).toBe(403);
    expect((await request(app).put(`/api/handover/${id}`).set(staff).send({ ...body, liveUrl: 'http://insecure.example' })).status).toBe(422);
    expect((await request(app).put(`/api/handover/${id}`).set(staff).send(body)).status).toBe(200);
    expect((await request(app).get('/api/handover').set(dan)).body.data).toHaveLength(1);
    expect((await request(app).get('/api/handover').set(bob)).body.data).toHaveLength(0);
    expect((await request(app).patch(`/api/handover/${id}/checklist/0`).set(dan).send({ done: true })).status).toBe(403);
    const ok = await request(app).patch(`/api/handover/${id}/checklist/1`).set(dan).send({ done: true });
    expect(ok.status).toBe(200);
    expect(ok.body.data.checklist[1].done).toBe(true);
    expect((await request(app).patch(`/api/handover/${id}/checklist/1`).set(bob).send({ done: false })).status).toBe(404);
  });
});

describe('meeting queue', () => {
  it('gives staff the queue across clients and clients only their own', async () => {
    await request(app).post('/api/meetings').set(alice).send({ title: 'Alice call' });
    await request(app).post('/api/meetings').set(bob).send({ title: 'Bob call' });
    const q = await request(app).get('/api/meetings?status=requested').set(staff);
    expect(q.body.data.map((m: any) => m.title)).toEqual(expect.arrayContaining(['Alice call', 'Bob call']));
    expect((await request(app).get('/api/meetings').set(alice)).body.data.every((m: any) => m.email.startsWith('user_alice'))).toBe(true);
  });
});

describe('teams', () => {
  const owner = { 'x-test-user': 'user_owner' };
  const member = { 'x-test-user': 'user_member', 'x-test-owner': 'user_owner' };
  it('lets only the owner invite, caps seats and refuses duplicates', async () => {
    expect((await request(app).post('/api/team/invites').set(member).send({ email: 'new@example.com' })).status).toBe(403);
    expect((await request(app).post('/api/team/invites').set(staff).send({ email: 'new@example.com' })).status).toBe(403);
    expect((await request(app).post('/api/team/invites').set(owner).send({ email: 'not-an-email' })).status).toBe(422);
    expect((await request(app).post('/api/team/invites').set(owner).send({ email: 'USER_OWNER@example.com' })).status).toBe(422);
    const ok = await request(app).post('/api/team/invites').set(owner).send({ email: 'Sam@Example.com' });
    expect(ok.status).toBe(201);
    expect(ok.body.data.email).toBe('sam@example.com');
    expect((await request(app).post('/api/team/invites').set(owner).send({ email: 'sam@example.com' })).status).toBe(409);
    for (let i = 0; i < 8; i++) await request(app).post('/api/team/invites').set(owner).send({ email: `p${i}@example.com` });
    expect((await request(app).post('/api/team/invites').set(owner).send({ email: 'one-too-many@example.com' })).body.error.code).toBe('seats_full');
    const list = await request(app).get('/api/team').set(owner);
    expect(list.body.data.invites).toHaveLength(9);
    expect(list.body.data.seats).toEqual({ used: 1, max: 10, held: 9 });
    await request(app).delete(`/api/team/invites/${ok.body.data._id}`).set(owner).expect(204);
  });
  it('removes members and lets a member leave', async () => {
    await Membership.create({ ownerId: 'user_owner', memberId: 'user_member', email: 'member@example.com' });
    expect((await request(app).get('/api/team').set(member)).body.data.members).toHaveLength(1);
    expect((await request(app).delete('/api/team/members/user_member').set(member)).status).toBe(403);
    await request(app).post('/api/team/leave').set(member).expect(204);
    expect((await request(app).post('/api/team/leave').set(member)).status).toBe(409);
    await Membership.create({ ownerId: 'user_owner', memberId: 'user_member2', email: 'm2@example.com' });
    await request(app).delete('/api/team/members/user_member2').set(owner).expect(204);
    expect((await request(app).delete('/api/team/members/user_member2').set(owner)).status).toBe(404);
  });
  it('shows a member the shared work but never the invoices', async () => {
    const proj = await request(app).post('/api/projects').set(staff).send({ clerkUserId: 'user_owner', name: 'Shared site' });
    expect((await request(app).get('/api/projects').set(member)).body.data.map((p: any) => p.name)).toContain('Shared site');
    expect((await request(app).get(`/api/projects/${proj.body.data._id}`).set(member)).status).toBe(200);
    expect((await request(app).get('/api/projects').set({ 'x-test-user': 'user_outsider' })).body.data).toHaveLength(0);
    expect((await request(app).get('/api/invoices').set(member)).status).toBe(403);
    expect((await request(app).get('/api/invoices').set(owner)).status).toBe(200);
  });
});

describe('staff queues', () => {
  it('gives staff the cross-client lists and counts, and keeps clients out', async () => {
    const p = await request(app).get('/api/projects').set(staff);
    expect(new Set(p.body.data.map((x: any) => x.clerkUserId)).size).toBeGreaterThan(1);
    const q = await request(app).get('/api/staff/queues').set(staff);
    expect(q.status).toBe(200);
    expect(q.body.data).toEqual(expect.objectContaining({ meetings: expect.any(Number), support: expect.any(Number), draftInvoices: expect.any(Number) }));
    expect((await request(app).get('/api/staff/queues').set(alice)).status).toBe(403);
    expect((await request(app).get('/api/staff/clients?q=ann').set(alice)).status).toBe(403);
    expect((await request(app).get('/api/staff/clients?q=ann').set(staff)).body.data[0].email).toBe('found@example.com');
    expect((await request(app).get('/api/invoices').set(staff)).status).toBe(200);
  });
});

describe('accepting an invitation', () => {
  const host = { 'x-test-user': 'user_host' };
  it('shows the invitation, joins only when they choose, and lets them decline', async () => {
    const inv = (await request(app).post('/api/team/invites').set(host).send({ email: 'user_joiner@example.com' }).expect(201)).body.data;
    await request(app).post('/api/team/invites').set(host).send({ email: 'user_nope@example.com' }).expect(201);
    expect((await request(app).get('/api/me').set({ 'x-test-user': 'user_stranger' })).body.data.invitation).toBeUndefined();
    const me = (await request(app).get('/api/me').set({ 'x-test-user': 'user_joiner' })).body.data;
    // Signing in no longer joins: it offers the invitation.
    expect(me).toEqual(expect.objectContaining({ orgRole: 'owner', ownerId: 'user_joiner', invoices: true }));
    expect(me.invitation).toEqual(expect.objectContaining({ id: inv._id, organization: 'user_host', blocked: false }));
    expect(await Membership.countDocuments({ memberId: 'user_joiner' })).toBe(0);
    // Someone else can't use the id.
    expect((await request(app).post(`/api/team/invites/${inv._id}/accept`).set({ 'x-test-user': 'user_stranger' })).status).toBe(404);
    const ok = await request(app).post(`/api/team/invites/${inv._id}/accept`).set({ 'x-test-user': 'user_joiner' });
    expect(ok.status).toBe(200);
    expect(await Membership.countDocuments({ memberId: 'user_joiner', ownerId: 'user_host' })).toBe(1);
    const { AuditEvent } = await import('../models/Admin.js');
    expect(await AuditEvent.exists({ action: 'team.join', entityId: 'user_host' })).toBeTruthy();
    // Declining: the owner sees it, it stops being offered, and it frees the seat.
    const nope = (await request(app).get('/api/me').set({ 'x-test-user': 'user_nope' })).body.data.invitation;
    await request(app).post(`/api/team/invites/${nope.id}/decline`).set({ 'x-test-user': 'user_nope' }).expect(204);
    expect((await request(app).get('/api/me').set({ 'x-test-user': 'user_nope' })).body.data.invitation).toBeUndefined();
    const team = (await request(app).get('/api/team').set(host)).body.data;
    expect(team.invites.map((i: any) => i.state)).toEqual(['declined']);
    expect(team.seats).toEqual({ used: 2, max: 10, held: 0 });
  });

  it('never moves someone who has their own work, and tells both sides', async () => {
    await request(app).post('/api/team/invites').set(host).send({ email: 'user_busy@example.com' }).expect(201);
    await request(app).post('/api/projects').set(staff).send({ clerkUserId: 'user_busy', name: 'Busy own site' });
    const inv = (await request(app).get('/api/me').set({ 'x-test-user': 'user_busy' })).body.data.invitation;
    expect(inv.blocked).toBe(true);
    expect((await request(app).post(`/api/team/invites/${inv.id}/accept`).set({ 'x-test-user': 'user_busy' })).body.error.code).toBe('has_own_work');
    const { Notification } = await import('../models/Desk.js');
    expect(await Notification.exists({ clerkUserId: 'user_host', title: /can’t join/ })).toBeTruthy();
    await request(app).post(`/api/team/invites/${inv.id}/decline`).set({ 'x-test-user': 'user_busy' }).expect(204);
    expect((await request(app).get('/api/me').set({ 'x-test-user': 'user_busy' })).body.data.invitation).toBeUndefined();
    const team = (await request(app).get('/api/team').set(host)).body.data;
    expect(team.invites.find((i: any) => i.email === 'user_busy@example.com').state).toBe('blocked');
    expect((await request(app).post(`/api/team/invites/${inv.id}/resend`).set(host)).body.error.code).toBe('has_own_work');
  });

  it('expires invitations after 14 days and lets the owner resend them', async () => {
    const { Invitation } = await import('../models/Team.js');
    const inv = (await request(app).post('/api/team/invites').set(host).send({ email: 'user_late@example.com' }).expect(201)).body.data;
    expect(new Date(inv.expiresAt).getTime() - Date.now()).toBeGreaterThan(13.9 * 86_400_000);
    expect((await request(app).post(`/api/team/invites/${inv._id}/resend`).set(host)).body.error.code).toBe('too_soon');
    const past = new Date(Date.now() - 86_400_000);
    await Invitation.updateOne({ _id: inv._id }, { $set: { expiresAt: past, sentAt: new Date(Date.now() - 15 * 86_400_000) } });
    expect((await request(app).get('/api/me').set({ 'x-test-user': 'user_late' })).body.data.invitation).toBeUndefined();
    expect((await request(app).post(`/api/team/invites/${inv._id}/accept`).set({ 'x-test-user': 'user_late' })).status).toBe(410);
    expect((await request(app).get('/api/team').set(host)).body.data.invites.find((i: any) => i.email === 'user_late@example.com').state).toBe('expired');
    const again = await request(app).post(`/api/team/invites/${inv._id}/resend`).set(host);
    expect(again.status).toBe(200);
    expect(again.body.data.sends).toBe(2);
    expect((await request(app).get('/api/me').set({ 'x-test-user': 'user_late' })).body.data.invitation.id).toBe(inv._id);
    expect((await request(app).post(`/api/team/invites/${inv._id}/resend`).set({ 'x-test-user': 'user_late' })).status).toBe(404);
  });

  it('joining twice at once is harmless', async () => {
    const inv = (await request(app).post('/api/team/invites').set(host).send({ email: 'user_twice@example.com' }).expect(201)).body.data;
    const who = { 'x-test-user': 'user_twice' };
    const [a, b] = await Promise.all([request(app).post(`/api/team/invites/${inv._id}/accept`).set(who), request(app).post(`/api/team/invites/${inv._id}/accept`).set(who)]);
    expect([a.status, b.status].filter((s) => s === 200).length).toBeGreaterThanOrEqual(1);
    expect([a.status, b.status].every((s) => s === 200 || s === 404)).toBe(true);
    expect(await Membership.countDocuments({ memberId: 'user_twice' })).toBe(1);
  });
});

describe('team roles, ownership and staff view', () => {
  it('lets the owner give a member invoice access', async () => {
    await Membership.create({ ownerId: 'user_boss', memberId: 'user_books', email: 'books@example.com' });
    const boss = { 'x-test-user': 'user_boss' };
    expect((await request(app).patch('/api/team/members/user_books').set({ 'x-test-user': 'user_books', 'x-test-owner': 'user_boss' }).send({ invoices: true })).status).toBe(403);
    expect((await request(app).patch('/api/team/members/user_books').set(boss).send({ invoices: 'yes' })).status).toBe(422);
    const r = await request(app).patch('/api/team/members/user_books').set(boss).send({ invoices: true });
    expect(r.body.data).toMatchObject({ memberId: 'user_books', canBill: true });
    expect((await request(app).get('/api/team').set(boss)).body.data.members[0].canBill).toBe(true);
    expect((await request(app).get('/api/invoices').set({ 'x-test-user': 'user_books', 'x-test-owner': 'user_boss', 'x-test-bill': '1' })).status).toBe(200);
    expect((await request(app).patch('/api/team/members/user_nobody').set(boss).send({ invoices: true })).status).toBe(404);
  });

  it('hands the account and everything in it to a member', async () => {
    const old = { 'x-test-user': 'user_founder' };
    await Membership.create({ ownerId: 'user_founder', memberId: 'user_heir', email: 'heir@example.com' });
    await Membership.create({ ownerId: 'user_founder', memberId: 'user_staffer', email: 'staffer@example.com' });
    await request(app).put('/api/onboarding').set(old).send({ step: 1, answers: { org: 'Founder Co' } });
    const proj = (await request(app).post('/api/projects').set(staff).send({ clerkUserId: 'user_founder', name: 'Founder site' })).body.data;
    expect((await request(app).post('/api/team/transfer').set({ 'x-test-user': 'user_heir', 'x-test-owner': 'user_founder' }).send({ memberId: 'user_heir' })).status).toBe(403);
    expect((await request(app).post('/api/team/transfer').set(old).send({ memberId: 'user_outsider' })).status).toBe(404);
    const { Retainer } = await import('../models/Retainer.js');
    const { Quote } = await import('../models/Quote.js');
    const care = await Retainer.create({ clientId: 'user_founder', clientName: 'F', clientEmail: 'f@example.com', title: 'Care', lines: [{ description: 'Care', quantity: 1, unitAmount: 1 }], dayOfMonth: 1 });
    const offer = await Quote.create({ number: 'Q-HEIR', clientId: 'user_founder', tierId: 'starter', lines: [], oneTimeTotal: 0, monthlyTotal: 0, catalogVersion: 1, contact: { name: 'F', email: 'f@example.com' } });
    const r = await request(app).post('/api/team/transfer').set(old).send({ memberId: 'user_heir' });
    expect(r.status).toBe(200);
    const { Project, Onboarding } = await import('../models/Work.js');
    expect((await Project.findById(proj._id))!.clerkUserId).toBe('user_heir');
    expect(await Onboarding.exists({ clerkUserId: 'user_heir' })).toBeTruthy();
    expect([(await Retainer.findById(care.id))!.clientId, (await Quote.findById(offer.id))!.clientId]).toEqual(['user_heir', 'user_heir']); // billing and proposals too
    expect(await Membership.exists({ memberId: 'user_heir' })).toBeNull();
    expect((await Membership.findOne({ memberId: 'user_founder' }))).toEqual(expect.objectContaining({ ownerId: 'user_heir', canBill: true }));
    expect((await Membership.findOne({ memberId: 'user_staffer' }))!.ownerId).toBe('user_heir');
    // Staff see who is on the account, from the owner's id or a member's.
    const view = await request(app).get('/api/staff/clients/user_founder/team').set(staff);
    expect(view.body.data).toEqual(expect.objectContaining({ accountId: 'user_heir', organization: 'Founder Co' }));
    expect(view.body.data.members.map((m: any) => m.memberId).sort()).toEqual(['user_founder', 'user_staffer']);
    expect((await request(app).get('/api/staff/clients/user_heir/team').set(old)).status).toBe(403);
  });
});

describe('inquiry subject', () => {
  const base = { name: 'Pat', email: 'pat@example.com', message: 'Hello, a question please.', consent: true };
  it('accepts a known subject, still accepts none, and rejects an unknown one', async () => {
    expect((await request(app).post('/api/inquiries').send({ ...base, subject: 'website' })).status).toBe(201);
    expect((await request(app).post('/api/inquiries').send(base)).status).toBe(201);
    expect((await request(app).post('/api/inquiries').send({ ...base, subject: 'free-money' })).status).toBe(422);
    // How they heard about us: optional, and only the listed answers.
    expect((await request(app).post('/api/inquiries').send({ ...base, source: 'ai' })).status).toBe(201);
    expect(await (await import('../models/Inquiry.js')).Inquiry.countDocuments({ source: 'ai' })).toBe(1);
    expect((await request(app).post('/api/inquiries').send({ ...base, source: 'billboard' })).status).toBe(422);
    const { Inquiry } = await import('../models/Inquiry.js');
    expect((await Inquiry.findOne({ email: 'pat@example.com', subject: 'website' }))?.subject).toBe('website');
  });
});
