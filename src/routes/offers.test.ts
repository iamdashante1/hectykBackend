import legalJson from '../catalog/legal.json' with { type: 'json' };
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
      req.principal = { clerkUserId: id, role: req.header('x-test-role') ?? 'client' };
      next();
    },
    ownerOrStaff: (_q: unknown, _s: unknown, next: () => void) => next(),
    requireRole: (...roles: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) =>
      roles.includes(req.principal?.role) ? next() : next(forbidden()),
  };
});
vi.mock('@clerk/express', async (orig) => ({ ...(await orig<object>()), getAuth: (req: any) => ({ userId: req.header('x-test-user') ?? null }) }));
vi.hoisted(() => Object.assign(process.env, { PORTAL_ENABLED: 'true', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789', TRUST_PROXY: '1' }));
const verified = vi.hoisted(() => new Map<string, string>());
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {}, isOnboarded: async () => false, describeUsers: async () => ({}), searchUsers: async () => [], inviteUser: async () => 'sent', findUserByEmail: async () => null,
  getUserEmail: async (id: string) => (id === 'user_unproven' ? 'known@example.com' : verified.get(id) ?? `${id}@example.com`),
  hasVerifiedEmail: async (id: string) => { if (id === 'user_broken') throw new Error('Clerk is down'); return id !== 'user_unproven'; },
}));

let mongod: MongoMemoryServer, app: import('express').Express;
let M: typeof import('../models/Offer.js'), O: typeof import('../services/offers.js'), Quote: typeof import('../models/Quote.js').Quote;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  M = await import('../models/Offer.js'); O = await import('../services/offers.js');
  ({ Quote } = await import('../models/Quote.js'));
  await Promise.all([M.Offer.init(), M.OfferHold.init()]);
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const { Project, Onboarding } = await import('../models/Work.js');
const { Inquiry } = await import('../models/Inquiry.js');
const { Membership } = await import('../models/Team.js');
const { Client } = await import('../models/Admin.js');
const { forgetFlags } = await import('../services/flags.js');
const DAY = 864e5, now = () => Date.now();
const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const as = (id: string) => ({ 'x-test-user': id });
let n = 0, me = '';
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  forgetFlags(); verified.clear(); me = `user_${++n}`;
});
const promo = (o: object = {}) => M.Offer.create({ name: 'Launch offer', amount: 5000, startsAt: new Date(now() - 5 * DAY), endsAt: new Date(now() + 5 * DAY), ...o });
const enquire = (email: string) => request(app).post('/api/inquiries').set('x-forwarded-for', `10.0.0.${++n}`).send({ name: 'Kim Lee', email, message: 'I would like a new website please.', consent: true });
const mine = async (id = me) => (await request(app).get('/api/me/offer').set(as(id)).expect(200)).body.data;
const holds = () => M.OfferHold.find().sort({ engagedAt: 1 });
const over = (h: object) => M.OfferHold.updateMany({}, { $set: h });
const base = () => ({ title: 'Site', clientId: me, contact: { name: 'Kim Lee', email: `${me}@example.com` }, tierId: 'starter', items: [], customLines: [] });
const propose = (o: object = {}) => request(app).post('/api/quotes/staff').set(staff).send({ ...base(), useOffer: true, ...o });
const send = async (id: string) => new URL((await request(app).post(`/api/quotes/${id}/send`).set(staff).expect(200)).body.data.viewUrl).pathname;
const accept = (path: string) => request(app).post(path).type('form').send({ typedName: 'Kim Lee', agree: 'yes', terms: legalJson.version });

describe('two calendar months, in Jamaica', () => {
  it.each([
    ['2027-01-20T15:00:00Z', '2027-03-21T04:59:59.999Z'],
    ['2026-12-31T15:00:00Z', '2027-03-01T04:59:59.999Z'], // 28 February
    ['2027-01-01T03:00:00Z', '2027-03-01T04:59:59.999Z'], // still 31 December there
    ['2027-12-31T15:00:00Z', '2028-03-01T04:59:59.999Z'], // 29 February
  ])('%s → %s', (from, to) => expect(O.monthsOn(new Date(from), 2).toISOString()).toBe(to));
});

describe('engaging during a promo', () => {
  it('counts each way, once each', async () => {
    await promo();
    await enquire('kim@example.com').expect(201);
    await request(app).post('/api/quotes').send({ tierId: 'starter', items: [{ id: 'page', qty: 1 }], name: 'Sam', email: 'sam@example.com', consent: true }).expect(201);
    await request(app).post('/api/projects/requests').set(as('user_brief')).send({ name: 'Shop', type: 'Website', goal: 'Sell our things online to everyone.' }).expect(201);
    await request(app).post('/api/meetings').set(as('user_meet')).send({ title: 'First chat' }).expect(201);
    await request(app).post('/api/projects').set(staff).send({ clerkUserId: 'user_proj', name: 'Site' }).expect(201);
    await O.recordEngagement({ account: 'user_onb' }, 'onboarding');
    expect((await holds()).map((h) => h.source).sort()).toEqual(['brief', 'enquiry', 'meeting', 'onboarding', 'project', 'quote']);
    expect((await holds())[0]).toMatchObject({ amount: 5000, name: 'Launch offer', email: 'kim@example.com' });
  });

  it('doesn’t count a pitch, a website added as finished, or a meeting staff put in', async () => {
    await promo();
    await request(app).post('/api/projects').set(staff).send({ clerkUserId: 'user_p', name: 'Site', status: 'pitch' }).expect(201);
    await request(app).post('/api/meetings').set(staff).send({ title: 'Internal' });
    expect(await holds()).toHaveLength(0);
  });

  it('counts only the first time, and to the end of the promo if that is later', async () => {
    await promo({ endsAt: new Date(now() + 200 * DAY) });
    await enquire('kim@example.com');
    const [first] = await holds();
    expect(first!.heldUntil.getTime()).toBeGreaterThan(now() + 199 * DAY);
    await enquire('KIM@example.com');
    const again = await holds();
    expect(again).toHaveLength(1); expect(again[0]!.engagedAt).toEqual(first!.engagedAt);
  });

  it('does nothing before a promo, after it, or while Promotions is off', async () => {
    await enquire('a@example.com');
    const o = await promo({ startsAt: new Date(now() + DAY) }); await enquire('b@example.com');
    await o.set({ startsAt: new Date(now() - 9 * DAY), endsAt: new Date(now() - 1000) }).save(); await enquire('c@example.com');
    await o.set({ endsAt: new Date(now() + DAY) }).save();
    await request(app).patch('/api/staff/flags/promotions').set(staff).send({ on: false }).expect(200);
    await enquire('d@example.com');
    expect(await holds()).toHaveLength(0);
    expect((await request(app).get('/api/offers')).body.data).toEqual([]);
  });

  it('still takes the enquiry when the promo part fails', async () => {
    await promo();
    await request(app).post('/api/projects/requests').set(as('user_broken')).send({ name: 'Shop', type: 'Website', goal: 'Sell our things online to everyone.' }).expect(201);
    const spy = vi.spyOn(M.OfferHold, 'create').mockRejectedValueOnce(new Error('database'));
    await enquire('kim@example.com').expect(201);
    spy.mockRestore();
    expect(await Inquiry.countDocuments()).toBe(1); expect(await holds()).toHaveLength(0);
  });

  it('is still for someone who only took back a brief', async () => {
    await promo();
    await Project.create({ clerkUserId: me, name: 'Idea', status: 'cancelled', cancelledFrom: 'requested', createdAt: new Date(now() - 30 * DAY) });
    await request(app).post('/api/meetings').set(as(me)).send({ title: 'Next thing' });
    expect(await holds()).toHaveLength(1);
  });

  it('isn’t for existing clients', async () => {
    await promo();
    await Project.create({ clerkUserId: me, name: 'Old', status: 'build', createdAt: new Date(now() - 30 * DAY) });
    await request(app).post('/api/meetings').set(as(me)).send({ title: 'Next thing' });
    expect(await holds()).toHaveLength(0); expect(await mine()).toBeNull();
  });
});

describe('what a client is entitled to', () => {
  it('is what they hold after the promo ended, ended early or changed', async () => {
    const o = await promo(); await enquire(`${me}@example.com`);
    await request(app).patch(`/api/staff/offers/${o.id}`).set(staff).send({ amount: 1000 }).expect(200);
    await request(app).post(`/api/staff/offers/${o.id}/end`).set(staff).expect(200);
    expect((await request(app).get('/api/offers')).body.data).toEqual([]);
    expect(await mine()).toMatchObject({ amount: 5000, held: true });
    expect((await holds())[0]!.clerkUserId).toBe(me); // the enquiry was theirs: same proven email
    await over({ heldUntil: new Date(now() - 1000) });
    expect(await mine()).toBeNull();
  });

  it('never comes from an email the account hasn’t proved, or from someone else', async () => {
    const o = await promo(); await enquire('known@example.com'); await o.set({ endsAt: new Date() }).save();
    expect(await mine('user_unproven')).toBeNull(); expect(await mine('user_other')).toBeNull();
    await request(app).get('/api/me/offer').expect(401);
  });

  it('is the account’s for its team, and moves when it is handed over', async () => {
    await promo(); await O.recordEngagement({ account: me }, 'meeting');
    await Membership.create({ ownerId: me, memberId: 'user_next', email: 'n@example.com' });
    await O.recordEngagement({ account: 'user_next' }, 'brief');
    expect(await holds()).toHaveLength(1);
    await O.moveHolds(me, 'user_next');
    expect((await holds())[0]!.clerkUserId).toBe('user_next');
  });

  it('keeps the first of two when records are joined', async () => {
    const o = await promo();
    const hold = (clerkUserId: string, ago: number) => M.OfferHold.create({ offerId: o._id, name: o.name, amount: 5000, clerkUserId, source: 'brief', engagedAt: new Date(now() - ago), heldUntil: new Date(now() + DAY) });
    await hold('local_a', 2 * DAY); await hold(me, DAY);
    await O.moveHolds('local_a', me);
    const left = await holds();
    expect(left).toHaveLength(1); expect(left[0]!.engagedAt.getTime()).toBeLessThan(now() - 1.5 * DAY);
  });
});

describe('proposals', () => {
  it('take the amount from the server, name it, and cap the date', async () => {
    const o = await promo(); await enquire(`${me}@example.com`); await o.set({ endsAt: new Date() }).save();
    const until = (await holds())[0]!.heldUntil;
    const q = (await propose({ validUntil: new Date(now() + 300 * DAY) }).expect(201)).body.data, v = q.versions[0];
    expect(v).toMatchObject({ discount: 5000, oneTimeTotal: 25000, offer: { name: 'Launch offer' } });
    expect(new Date(v.validUntil)).toEqual(until);
    const path = await send(q._id);
    expect((await request(app).get(path)).text).toContain('Launch offer');
    expect((await accept(path)).status).toBe(200);
    expect((await holds())[0]!.quoteId).toBe(q._id); expect(await mine()).toBeNull();
    await request(app).post(`/api/quotes/${q._id}/convert`).set(staff).send({ projectName: 'Site' }).expect(201);
    const { Invoice } = await import('../models/Invoice.js');
    expect((await Invoice.find({ quoteId: q._id })).reduce((s, i) => s + i.total, 0)).toBe(25000 * 100); // the offer is off the price they pay
  });

  it('refuse one that isn’t theirs, isn’t a set price, or is on top of another discount', async () => {
    expect((await propose().expect(422)).body.error.code).toBe('offer_unavailable');
    await promo();
    expect((await propose({ tierId: 'custom', customLines: [{ name: 'App', unitPrice: 9000, qty: 1 }] }).expect(422)).body.error.code).toBe('offer_tier');
    expect((await propose({ discount: 100 }).expect(422)).body.error.code).toBe('offer_not_combined');
    expect((await propose({ useOffer: undefined, discount: 700 }).expect(201)).body.data.versions[0]).toMatchObject({ discount: 700 });
  });

  it('can’t be accepted after the held date', async () => {
    await promo();
    const q = (await propose().expect(201)).body.data, path = await send(q._id);
    await Quote.updateOne({ _id: q._id }, { $set: { 'versions.0.validUntil': new Date(now() - 2 * DAY) } });
    expect((await accept(path)).status).toBe(409);
    expect((await holds())[0]!.usedAt).toBeUndefined();
  });

  it('use it once: a second proposal is refused, and it comes back if the first falls through', async () => {
    await promo();
    const a = (await propose().expect(201)).body.data, b = (await propose().expect(201)).body.data;
    const pa = await send(a._id), pb = await send(b._id);
    expect((await accept(pa)).status).toBe(200);
    expect((await accept(pb)).status).toBe(409);
    expect((await Quote.findById(b._id))!.status).toBe('proposed');
    await request(app).patch(`/api/quotes/${a._id}/status`).set(staff).send({ status: 'declined' }).expect(200);
    expect((await accept(pb)).status).toBe(200);
  });

  it('keep or drop it when edited', async () => {
    await promo();
    const q = (await propose().expect(201)).body.data;
    const patch = async (b: object) => (await request(app).patch(`/api/quotes/${q._id}/versions/1`).set(staff).send(b).expect(200)).body.data.versions[0];
    expect(await patch({ notes: 'Hello' })).toMatchObject({ discount: 5000, offer: { name: 'Launch offer' } });
    const none = await patch({ useOffer: false }); expect(none.discount).toBe(0); expect(none.offer).toBeUndefined();
    const own = await patch({ useOffer: false, discount: 200 }); expect(own.discount).toBe(200); expect(own.offer).toBeUndefined();
  });
});

describe('running promos', () => {
  const make = (b: object, who: object = staff) => request(app).post('/api/staff/offers').set(who as Record<string, string>).send({ name: 'Summer', amount: 3000, startsOn: '2030-06-01', endsOn: '2030-06-30', ...b });
  it('are made by admins only, one at a time, by whole days in Jamaica', async () => {
    await make({}, as(me)).expect(403); await make({}, { ...staff, 'x-test-role': 'team' }).expect(403);
    const o = (await make({}).expect(201)).body.data;
    expect(o).toMatchObject({ state: 'upcoming', startsAt: '2030-06-01T05:00:00.000Z', endsAt: '2030-07-01T05:00:00.000Z', holdMonths: 2 });
    expect((await make({ startsOn: '2030-06-30', endsOn: '2030-07-02' }).expect(409)).body.error.code).toBe('overlap');
    await make({ name: 'July', startsOn: '2030-07-01', endsOn: '2030-07-02' }).expect(201);
    for (const bad of [{ endsOn: '2030-05-01' }, { startsOn: '2020-01-01', endsOn: '2020-01-02' }, { startsOn: '2030-02-31' }, { amount: 0 }, { amount: 1.5 }, { name: '' }]) await make(bad).expect(422);
    await request(app).post(`/api/staff/offers/${o._id}/end`).set(staff).expect(200); // not started: gone
    expect(await M.Offer.countDocuments()).toBe(1);
  });

  it('show the public no client details, and staff how many hold it', async () => {
    await promo(); await enquire('kim@example.com');
    expect(Object.keys((await request(app).get('/api/offers')).body.data[0]).sort()).toEqual(['amount', 'endsAt', 'holdMonths', 'id', 'name', 'startsAt']);
    expect((await request(app).get('/api/staff/offers').set(staff)).body.data).toMatchObject({ on: true, offers: [{ state: 'running', holding: 1, used: 0 }] });
    await request(app).get('/api/staff/offers').set(as(me)).expect(403); await request(app).get('/api/staff/offers/for?email=kim@example.com').set(as(me)).expect(403);
    expect((await request(app).get('/api/staff/offers/for?email=kim@example.com').set(staff)).body.data).toMatchObject({ amount: 5000, held: true });
  });

  it('say what to show for a form that is off', async () => {
    await request(app).patch('/api/staff/flags/enquiries').set(staff).send({ on: false, message: 'Back on Monday.' });
    const r = (await request(app).get('/api/flags')).body;
    expect(r.data).toMatchObject({ enquiries: false, quotes: true }); expect(r.meta.messages).toMatchObject({ enquiries: 'Back on Monday.' });
  });

  it('ask for a new website build once per change, and try again after a failure', async () => {
    process.env.NETLIFY_BUILD_HOOK = 'x';
    const { rebuildIfChanged } = await import('../jobs/siteRebuild.js');
    const call = vi.fn(async () => new Response('', { status: 200 }));
    const run = (at = new Date()) => rebuildIfChanged(at, call as unknown as typeof fetch);
    await run(); await run(); expect(call).toHaveBeenCalledTimes(1);
    await promo({ startsAt: new Date(now() + DAY) });
    call.mockResolvedValueOnce(new Response('', { status: 500 })); await expect(run()).rejects.toThrow('500');
    await run(); await run(); expect(call).toHaveBeenCalledTimes(3);
    await run(new Date(now() + 2 * DAY)); expect(call).toHaveBeenCalledTimes(4); // it started
    await run(new Date(now() + 9 * DAY)); expect(call).toHaveBeenCalledTimes(5); // it ended
  });
});

describe('moving the launch offer over', () => {
  it('lists first, saves when told, and can run twice', async () => {
    const at = (d: string) => new Date(`${d}T15:00:00Z`);
    await Inquiry.create([{ name: 'A', email: 'a@example.com', message: 'x', consent: true, createdAt: at('2026-12-20') }, { name: 'A', email: 'a@example.com', message: 'x', consent: true, createdAt: at('2026-12-01') }, { name: 'Old', email: 'o@example.com', message: 'x', consent: true, createdAt: at('2026-10-01') }]);
    await Onboarding.create({ clerkUserId: me, completedAt: at('2026-12-22') });
    await Onboarding.create({ clerkUserId: 'user_team', completedAt: at('2026-12-22') });
    await Client.create({ name: 'Past', email: 'p@example.com', createdBy: 's' });
    await Quote.create({ number: 'Q-1', tierId: 'starter', lines: [], oneTimeTotal: 1, monthlyTotal: 0, catalogVersion: 1, contact: { name: 'P', email: 'p@example.com' }, status: 'accepted', createdAt: at('2026-12-02') });
    const skip = async (w: { account?: string | null }) => w.account === 'user_team';
    const dry = await O.moveLaunchOffer(false, skip);
    expect(dry).toMatchObject({ offer: 'would be added', notNew: 1, team: 1 }); expect(dry.people.map((p) => p.who).sort()).toEqual(['a@example.com', `${me}@example.com`].sort());
    expect(await M.Offer.countDocuments()).toBe(0); expect(await holds()).toHaveLength(0);
    await O.moveLaunchOffer(true, skip);
    expect((await holds()).map((h) => [h.source, h.heldUntil.toISOString()])).toEqual([['enquiry', '2027-02-02T04:59:59.999Z'], ['onboarding', '2027-02-23T04:59:59.999Z']]);
    expect(await O.moveLaunchOffer(true, skip)).toMatchObject({ offer: 'already there', people: [], already: 2 });
    expect(await M.Offer.countDocuments()).toBe(1);
  });
});
