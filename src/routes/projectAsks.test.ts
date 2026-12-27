import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  type Req = { header: (n: string) => string | undefined; principal?: { clerkUserId: string; role: string; ownerId?: string; orgRole?: string; teamAdmin?: boolean; projectIds?: string[] } };
  type Next = (e?: unknown) => void;
  const pass = (_q: unknown, _s: unknown, next: Next) => next();
  return {
    clerkConfigured: true, authenticate: pass, optionalAuth: pass, ownerOrStaff: pass,
    requireAuth: (req: Req, _s: unknown, next: Next) => {
      const id = req.header('x-test-user');
      if (!id) return next(unauthorized());
      req.principal = { clerkUserId: id, role: req.header('x-test-role') ?? 'client', ownerId: req.header('x-test-owner'), orgRole: req.header('x-test-owner') ? 'member' : 'owner', teamAdmin: req.header('x-test-admin') === '1', projectIds: req.header('x-test-projects')?.split(',') };
      next();
    },
    requireRole: (...roles: string[]) => (req: Req, _s: unknown, next: Next) => (roles.includes(req.principal?.role ?? '') ? next() : next(forbidden())),
  };
});
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {}, isOnboarded: async () => false, searchUsers: async () => [], inviteUser: async () => 'sent',
  getUserEmail: async (id: string) => `${id}@example.com`,
  describeUsers: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { id, name: `Name of ${id}`, email: `${id}@example.com` }])),
}));
// Real renderer, fake Resend: `sent` holds what would have gone out.
interface Sent { to: string; template: string; subject: string; html: string; text: string }
const sent: Sent[] = [];
let resendDown = false;
vi.mock('../services/email.js', async () => {
  const { renderEmail } = await import('../email/templates.js');
  const defaults = { dashboard_url: 'https://app.test/portal', settings_url: 'https://app.test/s', support_url: 'https://app.test/h', team_email: 'team@app.test' };
  return {
    teamAddress: () => 'team@app.test',
    sendTemplate: async (o: { to: string; template: string; data: Record<string, string> }) => {
      if (resendDown) return { status: 'failed', error: 'down' };
      try { sent.push({ to: o.to, template: o.template, ...renderEmail(o.template, o.data, { defaults, allowHttp: true }) }); return { status: 'accepted', providerId: 'x' }; }
      catch (e) { return { status: 'failed', error: (e as Error).message }; }
    },
  };
});

let mongod: MongoMemoryServer, app: import('express').Express;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  Object.assign(process.env, { MONGODB_URI: mongod.getUri(), PORTAL_ENABLED: 'true', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(() => { sent.length = 0; resendDown = false; });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const alice = { 'x-test-user': 'alice' }, bob = { 'x-test-user': 'bob' };
const amy = { 'x-test-user': 'amy', 'x-test-owner': 'alice' }, boss = { ...amy, 'x-test-user': 'boss', 'x-test-admin': '1' };
const { Project, DeliveryItem } = await import('../models/Work.js');
const { Approval } = await import('../models/Approval.js');
const { Invoice } = await import('../models/Invoice.js');
const { Notification } = await import('../models/Desk.js');
const { Testimonial } = await import('../models/Testimonial.js');
beforeEach(async () => { await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({}))); });

type P = { id: string };
const make = async (status = 'build', over: object = {}) => (await Project.create({ clerkUserId: 'alice', name: 'Coastline', status, ...over } as never)) as unknown as P;
type Who = Record<string, string>;
const ask = (p: P, kind: string, reason = 'We ran out of budget', who: Who = alice) => request(app).post(`/api/projects/${p.id}/ask`).set(who).send({ kind, reason });
const takeBack = (p: P, who: Who = alice) => request(app).delete(`/api/projects/${p.id}/ask`).set(who);
const answer = async (p: P, body: object, askId?: string) => request(app).post(`/api/projects/${p.id}/ask/answer`).set(staff).send({ askId: askId ?? String(((await now(p)).ask as unknown as { _id: unknown })._id), ...body });
const move = (p: P, status: string) => request(app).patch(`/api/projects/${p.id}`).set(staff).send({ status });
const now = async (p: P) => (await Project.findById(p.id))!;
const told = async (id: string) => (await Notification.find({ clerkUserId: id }).sort({ _id: 1 }).lean()).map((n) => n.title);

describe('asking to cancel, pause or resume', () => {
  it('cancels only once staff accept, takes designs back and leaves the money alone', async () => {
    const p = await make('design');
    const inv = await Invoice.create({ number: 'HX-1', clerkUserId: 'alice', clientName: 'A', clientEmail: 'a@x.co', currency: 'JMD', lineItems: [{ description: 'Deposit', quantity: 1, unitAmount: 100 }], total: 100, status: 'issued' });
    await DeliveryItem.create({ clerkUserId: 'alice', quoteId: new mongoose.Types.ObjectId(), projectId: p.id, addonId: 'x', name: 'Booking', qty: 1, billing: 'one-time' });
    await request(app).post(`/api/projects/${p.id}/emails`).set(staff).send({ template: 'design-review', deliverable: 'Home', previewUrl: 'https://p.example.com' }).expect(201);
    const r = await ask(p, 'cancel').expect(201);
    expect(r.body.data).toMatchObject({ status: 'design', ask: { kind: 'cancel', reason: 'We ran out of budget', name: 'Name of alice' } });
    expect(await told('staff')).toContain('Asked to cancel: Coastline');
    expect((await request(app).get('/api/staff/queues').set(staff)).body.data.projectAsks).toHaveLength(1);
    const got = sent.find((m) => m.template === 'project-request' && m.to === 'alice@example.com')!;
    expect(got.subject).toBe('We’ve got your request to cancel Coastline'); expect(got.html).toContain('We ran out of budget');
    const open = (await request(app).get(`/api/projects/${p.id}/open-work`).set(staff).expect(200)).body.data;
    expect([open.invoices.length, open.plans.length, open.addons.length]).toEqual([1, 0, 1]);
    expect((await answer(p, { decision: 'accept' })).status).toBe(200);
    const done = await now(p);
    expect(done).toMatchObject({ status: 'cancelled', cancelledFrom: 'design', cancelReason: 'We ran out of budget' });
    expect(done.ask).toBeUndefined(); expect(done.cancelledAt).toBeInstanceOf(Date);
    expect((await Approval.findOne({ projectId: p.id }))!.status).toBe('withdrawn');
    expect((await Invoice.findById(inv._id))!.status).toBe('issued');
    expect(await told('alice')).toContain('Coastline is cancelled');
    expect(sent.filter((m) => m.template === 'project-cancelled' && m.to === 'alice@example.com')).toHaveLength(1);
    expect(sent.some((s) => s.template === 'status')).toBe(false); // never "Now in Cancelled"
  });

  it('cancels a brief nobody accepted at once, but not one that was just accepted', async () => {
    const p = await make('requested');
    expect((await ask(p, 'cancel').expect(200)).body.data.status).toBe('cancelled');
    expect(sent.some((m) => m.template === 'project-cancelled')).toBe(false); // nothing had started
    await move(p, 'cancelled').then((r) => expect(r.status).toBe(422));
    const q = await make('requested');
    const [a, b] = await Promise.all([ask(q, 'cancel'), move(q, 'onboarding')]);
    const end = await now(q);
    const cancelled = end.status === 'cancelled'; // either may win, but only one of them
    expect(end.status).toBe(cancelled ? 'cancelled' : 'onboarding');
    expect(cancelled ? a.status : b.status).toBe(200);
    expect(cancelled ? [200, 409] : [200, 201, 409]).toContain(cancelled ? b.status : a.status);
    expect(!!end.cancelledAt).toBe(end.status === 'cancelled');
  });

  it('refuses a staff change based on a status that moved on', async () => {
    const p = await make('requested');
    const find = Project.findById.bind(Project);
    const spy = vi.spyOn(Project, 'findById').mockImplementationOnce(((id: string) => find(id).then(async (d) => { await Project.updateOne({ _id: id }, { $set: { status: 'cancelled' } }); return d; })) as never);
    expect((await move(p, 'onboarding')).body.error.code).toBe('changed');
    spy.mockRestore();
    expect((await now(p)).status).toBe('cancelled');
  });

  it('pauses and resumes where it left off', async () => {
    const p = await make('build');
    await ask(p, 'resume').expect(409);
    await ask(p, 'pause', '').expect(201);
    expect((await answer(p, { decision: 'accept' })).body.data).toMatchObject({ status: 'paused', pausedFrom: 'build', askAnswer: { kind: 'pause', accepted: true } });
    await ask(p, 'pause').expect(409);
    await ask(p, 'resume', '').expect(201);
    expect((await answer(p, { decision: 'accept' })).body.data.status).toBe('build');
    expect((await now(p)).pausedFrom).toBeUndefined();
    await move(p, 'review').then((r) => expect(r.status).toBe(200)); await move(p, 'paused'); // paused by staff: the same
    expect((await now(p)).pausedFrom).toBe('review');
  });

  it('keeps one request at a time, and cancelling replaces pausing', async () => {
    const p = await make();
    await ask(p, 'pause').expect(201); await ask(p, 'pause').expect(409);
    const old = String(((await now(p)).ask as unknown as { _id: unknown })._id);
    await ask(p, 'cancel').expect(201); await ask(p, 'cancel').expect(409); await ask(p, 'pause').expect(409);
    expect((await answer(p, { decision: 'accept' }, old)).body.error.code).toBe('changed'); // staff read the older one
    expect((await now(p)).status).toBe('build');
  });

  it('can be taken back until it is answered', async () => {
    const p = await make();
    await ask(p, 'cancel').expect(201);
    const id = String(((await now(p)).ask as unknown as { _id: unknown })._id);
    await takeBack(p).expect(200); await takeBack(p).expect(409);
    expect((await answer(p, { decision: 'accept' }, id)).status).toBe(409);
    expect((await now(p)).status).toBe('build');
    await ask(p, 'cancel').expect(201);
    const again = String(((await now(p)).ask as unknown as { _id: unknown })._id); // read first: it is gone once taken back
    const [t, a] = await Promise.all([takeBack(p), answer(p, { decision: 'accept' }, again)]);
    expect([t.status, a.status].filter((s) => s === 200)).toHaveLength(1);
    expect((await now(p)).status).toBe(a.status === 200 ? 'cancelled' : 'build');
  });

  it('shows the client why, when it is turned down', async () => {
    const p = await make();
    await ask(p, 'pause').expect(201);
    expect((await answer(p, { decision: 'decline' })).status).toBe(422);
    expect((await answer(p, { decision: 'decline', note: 'We launch on Friday.' })).status).toBe(200);
    expect((await request(app).get(`/api/projects/${p.id}`).set(alice)).body.data.askAnswer).toMatchObject({ accepted: false, note: 'We launch on Friday.' });
    expect(await told('alice')).toContain('About your request to pause Coastline');
  });

  it('is only for people who speak for the account', async () => {
    const p = await make();
    await ask(p, 'cancel', 'Why not', amy).expect(403); await ask(p, 'cancel', 'Why not', bob).expect(404);
    await ask(p, 'cancel', 'Why not', { ...amy, 'x-test-projects': 'f'.repeat(24) }).expect(404);
    await ask(p, 'cancel', 'Why not', staff).expect(403);
    await request(app).post(`/api/projects/${p.id}/ask`).send({ kind: 'cancel', reason: 'Why not' }).expect(401);
    await ask(p, 'cancel', '').expect(422); await ask(p, 'launch').expect(422);
    await ask(p, 'cancel', 'Budget', boss).expect(201);
    expect(await told('alice')).toEqual(['Name of boss asked us to cancel Coastline']); // the owner hears about it
    await takeBack(p, bob).expect(404); await takeBack(p, amy).expect(403);
    for (const path of ['ask/answer', 'cancel']) await request(app).post(`/api/projects/${p.id}/${path}`).set(alice).send({ reason: 'x' }).expect(403);
    await request(app).get(`/api/projects/${p.id}/open-work`).set(alice).expect(403);
    await ask(await make('pitch'), 'cancel').expect(404);
    for (const s of ['launched', 'declined', 'cancelled']) for (const k of ['cancel', 'pause', 'resume']) await ask(await make(s, s === 'declined' ? { brief: { type: 'Website', goal: 'A new site' } } : {}), k, 'Why not', boss).expect(409);
  });

  it('lets staff cancel it themselves, and open it again', async () => {
    const p = await make('paused', { pausedFrom: 'design' });
    await request(app).post(`/api/projects/${p.id}/cancel`).set(staff).send({}).expect(422);
    await request(app).post(`/api/projects/${p.id}/cancel`).set(staff).send({ reason: 'Asked by email' }).expect(200);
    await request(app).post(`/api/projects/${p.id}/cancel`).set(staff).send({ reason: 'Again' }).expect(409);
    await move(p, 'design').then((r) => expect(r.status).toBe(200));
    const again = await now(p);
    expect([again.status, again.cancelledAt, again.cancelReason, again.cancelledFrom, again.pausedFrom]).toEqual(['design', undefined, undefined, undefined, undefined]);
  });

  it('keeps a cancelled project as it ended, until it is opened again', async () => {
    const p = await make('build', { milestones: [{ title: 'Design', done: true }] });
    const d = await DeliveryItem.create({ clerkUserId: 'alice', quoteId: p.id, projectId: p.id, addonId: 'x', name: 'Blog', qty: 1, billing: 'one-time' });
    const milestones = () => request(app).patch(`/api/projects/${p.id}`).set(staff).send({ milestones: [{ title: 'Design', done: false }] });
    const addon = () => request(app).patch(`/api/delivery/${d.id}`).set(staff).send({ status: 'delivered' });
    await request(app).post(`/api/projects/${p.id}/cancel`).set(staff).send({ reason: 'Asked by email' }).expect(200);
    for (const r of [await milestones(), await addon()]) expect([r.status, r.body.error.code]).toEqual([409, 'cancelled']);
    for (const status of ['launched', 'pitch', 'declined', 'requested']) expect((await move(p, status)).status).toBe(409);
    expect((await now(p)).milestones[0]!.done).toBe(true); expect((await DeliveryItem.findById(d.id))!.status).not.toBe('delivered');
    // What settling it needs still works.
    await request(app).put(`/api/handover/${p.id}`).set(staff).send({ checklist: [], guides: [] }).expect(200);
    await request(app).post('/api/tasks').set(staff).send({ title: 'Send the files', projectId: p.id }).expect(201);
    expect((await move(p, 'build')).status).toBe(200);
    expect((await milestones()).status).toBe(200); expect((await addon()).status).toBe(200);
    const brief = await make('cancelled', { cancelledFrom: 'requested', cancelledAt: new Date() });
    expect((await move(brief, 'requested')).status).toBe(200);
  });

  it('drops a request that a staff change made pointless', async () => {
    const p = await make(); await ask(p, 'pause').expect(201);
    await move(p, 'launched'); expect((await now(p)).ask).toBeUndefined();
  });

  it('no longer holds up closing the account, or a new-client promo', async () => {
    const { blockers } = await import('../services/closure.js');
    const p = await make(); expect((await blockers('alice')).map((b) => b.kind)).toEqual(['project']);
    await request(app).post(`/api/projects/${p.id}/cancel`).set(staff).send({ reason: 'Asked by email' }).expect(200);
    expect(await blockers('alice')).toEqual([]);
  });

  it('keeps a review they already left theirs to change, but takes no new one', async () => {
    const review = { rating: 5, quote: 'They built us a website we are proud of.', name: 'Alex', role: '', company: '', agree: true };
    const put = () => request(app).put('/api/testimonials/mine').set(alice).send(review);
    const p = await make(); await ask(p, 'cancel').expect(201); await answer(p, { decision: 'accept' });
    await put().expect(409);
    await Testimonial.create({ clerkUserId: 'alice', ...review, by: 'alice', agreedAt: new Date() });
    await put().expect(200);
    expect((await request(app).get('/api/testimonials/mine').set(alice)).body.data.isClient).toBe(true);
    expect((await request(app).get('/api/testimonials/mine/ask').set(alice)).body.data).toBeNull();
  });
});
