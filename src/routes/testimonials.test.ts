import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/hectyk-test'; });

// The signed-in person comes from x-test-user; like the real middleware, a Membership row makes them a team member,
// with its role (team admin) and project limits.
vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  const { Membership } = await import('../models/Team.js');
  const principal = async (req: any) => {
    const id = req.header('x-test-user');
    if (!id) return null;
    const p: any = { clerkUserId: id, role: req.header('x-test-role') ?? 'client' };
    if (p.role === 'client') {
      const m = await Membership.findOne({ memberId: id }).lean();
      if (m) {
        Object.assign(p, { ownerId: m.ownerId, orgRole: 'member', canBill: !!m.canBill, teamAdmin: m.role === 'admin' });
        if (m.role !== 'admin' && m.allProjects === false) p.projectIds = (m.projectIds ?? []).map(String);
      } else p.orgRole = 'owner';
    }
    return p;
  };
  return {
    clerkConfigured: true,
    authenticate: (_q: unknown, _s: unknown, next: () => void) => next(),
    optionalAuth: async (req: any, _s: unknown, next: () => void) => { req.principal = (await principal(req)) ?? undefined; next(); },
    requireAuth: async (req: any, _s: unknown, next: (e?: unknown) => void) => { const p = await principal(req); if (!p) return next(unauthorized()); req.principal = p; next(); },
    canSeeInvoices: (p: any) => p?.orgRole !== 'member' || !!p.canBill,
    ownerOrStaff: (req: any, _s: unknown, next: (e?: unknown) => void) => (req.principal?.orgRole === 'member' && !req.principal.canBill ? next(forbidden()) : next()),
    requireRole: (...roles: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) => (roles.includes(req.principal?.role) ? next() : next(forbidden())),
  };
});
vi.mock('@clerk/express', async (orig) => ({ ...(await orig<object>()), getAuth: (req: any) => ({ userId: req.header('x-test-user') ?? null }) }));
// The emailed code has its own tests (fixes.test.ts).
vi.mock('../services/confirmCodes.js', () => ({ sendCode: async () => 'a•••@example.com', spendCode: async () => {} }));
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {},
  isOnboarded: async () => true,
  getUserEmail: async (id: string) => `${id}@example.com`,
  describeUsers: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { id, name: id, email: `${id}@example.com` }])),
  searchUsers: async () => [],
}));

let mongod: MongoMemoryServer, app: import('express').Express;
const { Testimonial } = await import('../models/Testimonial.js');
const { Project } = await import('../models/Work.js');
const { Membership } = await import('../models/Team.js');
const { Notification } = await import('../models/Desk.js');
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

let n = 0, me = '';
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  me = `user_${++n}`;
  await Project.create({ clerkUserId: me, name: 'Site', status: 'launched' });
});
const as = (id = me) => ({ 'x-test-user': id });
const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const good = { rating: 5, quote: 'They built us a website we are proud of.', name: 'Alex Morgan', role: 'Owner', company: 'Coastline', agree: true };
const save = (b: object = good, id = me) => request(app).put('/api/testimonials/mine').set(as(id)).send(b);
const live = async () => (await request(app).get('/api/testimonials').expect(200)).body.data;
const queue = async (q = '') => (await request(app).get(`/api/staff/testimonials${q}`).set(staff).expect(200)).body.data;
const decide = (t: any, status: string, version = t.version) => request(app).patch(`/api/staff/testimonials/${t._id}`).set(staff).send({ status, version });

describe('client reviews', () => {
  it('stays off the website until staff publish it, then shows only what they agreed to', async () => {
    expect((await save().expect(200)).body.data.status).toBe('pending');
    expect(await live()).toEqual([]);
    expect((await Notification.findOne({ clerkUserId: 'staff' }))!.title).toBe('Alex Morgan left a 5-star review');
    expect((await request(app).get('/api/staff/queues').set(staff)).body.data.testimonials).toBe(1);
    const [t] = await queue('?status=pending');
    await decide(t, 'published').expect(200);
    const [shown] = await live();
    expect(Object.keys(shown).sort()).toEqual(['_id', 'company', 'name', 'quote', 'rating', 'role']);
    expect(await Notification.countDocuments({ clerkUserId: me })).toBe(1);
    await decide(t, 'published').expect(200); // pressed twice: told once
    expect(await Notification.countDocuments({ clerkUserId: me })).toBe(1);
  });

  it('comes off the website when they change it, and needs approving again', async () => {
    await save(); await decide((await queue())[0], 'published');
    await save({ ...good, quote: 'Actually it took a little longer than planned.' }).expect(200);
    expect(await live()).toEqual([]);
    expect(await Testimonial.countDocuments()).toBe(1);
  });

  it('never publishes words staff haven’t read', async () => {
    await save(); const [seen] = await queue();
    await save({ ...good, quote: 'Something completely different now.' });
    expect((await decide(seen, 'published').expect(409)).body.error.code).toBe('changed');
    expect(await live()).toEqual([]);
  });

  it('can be declined, taken down by staff, and removed by the client', async () => {
    await save(); const [t] = await queue();
    await decide(t, 'declined').expect(200);
    expect((await request(app).get('/api/testimonials/mine').set(as())).body.data.testimonial.status).toBe('declined');
    await decide(t, 'published').expect(200); await decide(t, 'declined').expect(200);
    expect(await live()).toEqual([]);
    await decide(t, 'published').expect(200);
    await request(app).delete('/api/testimonials/mine').set(as()).expect(204);
    await request(app).delete('/api/testimonials/mine').set(as()).expect(204);
    expect(await live()).toEqual([]);
  });

  it('refuses anything incomplete, or without their permission', async () => {
    for (const bad of [{ rating: 0 }, { rating: 6 }, { rating: 4.5 }, { quote: 'Too short' }, { quote: 'x'.repeat(801) }, { name: '' }, { agree: false }, { agree: undefined }, { status: 'published' }, { name: 'A\nB' }])
      await save({ ...good, ...bad }).expect(422);
    expect(await Testimonial.countDocuments()).toBe(0);
  });

  it('is only for real clients, and speaks for the account', async () => {
    expect((await save(good, 'user_new').expect(409)).body.error.code).toBe('no_project');
    await Project.create({ clerkUserId: 'user_ask', name: 'Idea', status: 'requested' });
    await save(good, 'user_ask').expect(409);
    await Membership.create([{ ownerId: me, memberId: 'user_plain', email: 'p@example.com' }, { ownerId: me, memberId: 'user_adm', email: 'a@example.com', role: 'admin' }]);
    await save(good, 'user_plain').expect(403);
    await request(app).delete('/api/testimonials/mine').set(as('user_plain')).expect(403);
    expect((await request(app).get('/api/testimonials/mine').set(as('user_plain'))).body.data.mayWrite).toBe(false);
    await save(good, 'user_adm').expect(200);
    expect((await Testimonial.find().lean()).map((t) => t.clerkUserId)).toEqual([me]);
  });

  it('keeps clients and strangers out of the staff side', async () => {
    await save(); const [t] = await queue();
    await request(app).get('/api/staff/testimonials').set(as()).expect(403);
    await request(app).patch(`/api/staff/testimonials/${t._id}`).set(as()).send({ status: 'published', version: t.version }).expect(403);
    await request(app).get('/api/testimonials/mine').expect(401);
    await save(good).set(staff).expect(403);
    await decide({ _id: 'nope', version: 1 }, 'published').expect(404);
    expect((await Testimonial.findOne())!.status).toBe('pending');
  });

  describe('asking when a project launches', () => {
    const ask = async (id = me) => (await request(app).get('/api/testimonials/mine/ask').set(as(id)).expect(200)).body.data;
    const close = (id = me) => request(app).post('/api/testimonials/mine/ask/close').set(as(id)).send({});
    const make = (extra: object = {}) => Project.create({ clerkUserId: me, name: 'Shop', status: 'review', ...extra });
    const move = (p: { id: string }, status: string) => request(app).patch(`/api/projects/${p.id}`).set(staff).send({ status }).expect(200);
    const daysPass = (days: number) => Project.updateMany({ 'reviewAsk.closedAt': { $exists: true } }, { $set: { 'reviewAsk.closedAt': new Date(Date.now() - days * 864e5) } });

    it('asks once staff mark it launched, never about older launches or other stages', async () => {
      expect(await ask()).toBeNull(); // launched before this existed
      const p = await make();
      await move(p, 'build'); expect(await ask()).toBeNull();
      await move(p, 'launched'); expect(await ask()).toEqual({ projectId: p.id, name: 'Shop' });
      await move(p, 'paused'); expect(await ask()).toBeNull();
      const old = await make({ clerkUserId: 'user_old', addedFinished: true });
      await move(old, 'launched'); expect(await ask('user_old')).toBeNull();
    });

    it('asks once more a week after it is closed, then never again', async () => {
      const p = await make(); await move(p, 'launched');
      await close().expect(204); await close().expect(204); // pressed twice: counts once
      expect((await Project.findById(p.id))!.reviewAsk!.closed).toBe(1);
      expect(await ask()).toBeNull();
      await daysPass(6); expect(await ask()).toBeNull();
      await daysPass(8); expect((await ask()).name).toBe('Shop');
      await close().expect(204); await daysPass(60);
      expect(await ask()).toBeNull();
      await move(p, 'build'); await move(p, 'launched'); // launched again: already asked
      expect(await ask()).toBeNull();
    });

    it('stops once they leave a review, even if they take it back', async () => {
      await move(await make(), 'launched');
      await save().expect(200); expect(await ask()).toBeNull();
      await request(app).delete('/api/testimonials/mine').set(as()).expect(204);
      expect(await ask()).toBeNull();
      await move(await make({ name: 'Second' }), 'launched'); // a later project may be asked about
      expect((await ask()).name).toBe('Second');
    });

    it('asks only people who can answer, about their own account, and follows a transfer', async () => {
      await move(await make(), 'launched');
      await Membership.create([{ ownerId: me, memberId: 'user_plain', email: 'p@example.com' }, { ownerId: me, memberId: 'user_adm', email: 'a@example.com', role: 'admin' }]);
      expect(await ask('user_plain')).toBeNull(); await close('user_plain').expect(403);
      expect(await ask('user_other')).toBeNull(); await close('user_other').expect(204);
      expect((await request(app).get('/api/testimonials/mine/ask').set(staff).expect(200)).body.data).toBeNull();
      await request(app).get('/api/testimonials/mine/ask').expect(401);
      expect((await ask('user_adm')).name).toBe('Shop');
      await request(app).post('/api/team/transfer').set(as()).send({ memberId: 'user_adm' }).expect(200);
      expect((await ask('user_adm')).name).toBe('Shop'); expect(await ask()).toBeNull();
    });
  });

  it('moves with the account when it is handed over', async () => {
    await save();
    await Membership.create({ ownerId: me, memberId: 'user_next', email: 'n@example.com' });
    await request(app).post('/api/team/transfer').set(as()).send({ memberId: 'user_next' }).expect(200);
    expect((await Testimonial.findOne())!.clerkUserId).toBe('user_next');
  });
});
