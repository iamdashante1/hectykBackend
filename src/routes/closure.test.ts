import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/hectyk-test';
  process.env.CLERK_SECRET_KEY = 'sk_test_x'; process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_x';
});

// The real sign-in check and account lookups, with only Clerk itself stood in for.
type Login = { id: string; password: string | null; email: string; first: string; role?: string; banned?: boolean };
const clerk = vi.hoisted(() => ({ people: new Map<string, any>(), down: false }));
vi.mock('@clerk/express', () => {
  const err = (status: number) => Object.assign(new Error('clerk'), { status });
  const get = (id: string) => { if (clerk.down) throw err(500); const p = clerk.people.get(id); if (!p) throw err(404); return p; };
  const user = (p: any) => ({
    id: p.id, firstName: p.first, lastName: null, passwordEnabled: !!p.password, publicMetadata: p.role ? { role: p.role } : {}, unsafeMetadata: {}, hasImage: false,
    primaryEmailAddressId: 'e', emailAddresses: [{ id: 'e', emailAddress: p.email, verification: { status: 'verified' } }],
  });
  return {
    clerkMiddleware: () => (_q: unknown, _s: unknown, next: () => void) => next(),
    getAuth: (req: any) => { const id = req.header('x-test-user') ?? null; return { userId: id, sessionClaims: id ? { metadata: { role: req.header('x-test-role') } } : null }; },
    clerkClient: {
      users: {
        getUser: async (id: string) => user(get(id)),
        getUserList: async (q: any) => { if (clerk.down) throw err(500); return { data: [...clerk.people.values()].filter((p) => (!q.userId || q.userId.includes(p.id)) && (!q.emailAddress || q.emailAddress.includes(p.email))).map(user) }; },
        verifyPassword: async ({ userId, password }: any) => { if (get(userId).password !== password) throw err(422); return { verified: true }; },
        banUser: async (id: string) => { get(id).banned = true; },
        deleteUser: async (id: string) => { get(id); clerk.people.delete(id); },
        updateUserMetadata: async (id: string) => user(get(id)),
      },
      invitations: { getInvitationList: async () => ({ data: [] }) },
    },
  };
});

const mail: { to: string; template: string; data: Record<string, string> }[] = [];
// The emailed code has its own tests (fixes.test.ts).
vi.mock('../services/confirmCodes.js', () => ({ sendCode: async () => 'a•••@example.com', spendCode: async () => {} }));
vi.mock('../services/email.js', () => ({ teamAddress: () => 'team@app.test', sendTemplate: async (o: any) => { mail.push(o); return { status: 'accepted', providerId: 'x' }; } }));

let mongod: MongoMemoryServer, app: import('express').Express;
const { Closure } = await import('../models/Closure.js');
const { Project, Onboarding, Preference } = await import('../models/Work.js');
const { Invoice } = await import('../models/Invoice.js');
const { Meeting, Notification } = await import('../models/Desk.js');
const { Retainer } = await import('../models/Retainer.js');
const { Membership, Invitation } = await import('../models/Team.js');
const { Client, DeviceToken } = await import('../models/Admin.js');
const { Testimonial } = await import('../models/Testimonial.js');
const { Subscriber } = await import('../models/Subscriber.js');
const { runClosures } = await import('../services/closure.js');
const { notify } = await import('../services/notify.js');

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const DAY = 864e5;
let n = 0, me = '';
const login = (id: string, o: Partial<Login> = {}) => { clerk.people.set(id, { id, password: 'right-pass', email: `${id}@example.com`, first: 'Alex', ...o }); return id; };
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  clerk.people.clear(); clerk.down = false; mail.length = 0;
  me = login(`user_${++n}`); // a new person each time, so the limit on tries starts again
});
const as = (id = me) => ({ 'x-test-user': id });
const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const ask = (body: object = { password: 'right-pass' }, id = me) => request(app).post('/api/me/closure').set(as(id)).send(body);
const later = (days: number) => new Date(Date.now() + days * DAY + 60_000);
/** Moves the request into the past, as if `days` had gone by. */
const age = async (days: number, id = me) => { const c = (await Closure.findOne({ clerkUserId: id }))!; c.closesAt = new Date(c.closesAt.getTime() - days * DAY); c.clearsAt = new Date(c.clearsAt.getTime() - days * DAY); await c.save(); };
const invoice = (o = {}) => Invoice.create({ number: `HX-${++n}`, clerkUserId: me, clientName: 'Alex', clientEmail: `${me}@example.com`, currency: 'JMD', lineItems: [{ description: 'Site', quantity: 1, unitAmount: 100 }], total: 100, status: 'issued', ...o });

describe('asking to delete an account', () => {
  it('schedules it for 30 days, tells them and the team, and closes the portal at once', async () => {
    const r = await ask().expect(201);
    expect(Math.round((new Date(r.body.data.closesAt).getTime() - Date.now()) / DAY)).toBe(30);
    expect(mail).toMatchObject([{ to: `${me}@example.com`, template: 'account-closing' }]);
    expect(mail[0]!.data.close_date).toMatch(/\d{4}/);
    expect((await Notification.findOne({ clerkUserId: 'staff' }))!.title).toContain('asked to delete');
    expect((await request(app).get('/api/me').set(as())).body.data).toMatchObject({ closesAt: r.body.data.closesAt });
    for (const url of ['/api/projects', '/api/invoices', '/api/files', '/api/meetings', '/api/support', '/api/notifications', '/api/preferences', '/api/team', '/api/onboarding', '/api/approvals', '/api/handover', '/api/delivery', '/api/quotes'])
      expect([url, (await request(app).get(url).set(as())).body.error?.code]).toEqual([url, 'account_closing']);
    await ask().expect(201); // asked twice: same date, no second email
    expect(await Closure.countDocuments()).toBe(1);
    expect(mail).toHaveLength(1);
  });

  it('needs their own password, and stops guessing', async () => {
    expect((await ask({})).body.error.code).toBe('wrong_password');
    expect((await ask({ confirm: 'DELETE' })).body.error.code).toBe('wrong_password');
    for (let i = 0; i < 3; i++) await ask({ password: 'nope' }).expect(422);
    await ask().expect(429);
    expect(await Closure.countDocuments()).toBe(0);
  });

  it('asks people without a password to type DELETE', async () => {
    login(me, { password: null });
    expect((await request(app).get('/api/me/closure').set(as())).body.data).toMatchObject({ password: false, blockers: [] });
    expect((await ask({ confirm: 'yes' })).body.error.code).toBe('not_confirmed');
    await ask({ confirm: 'delete' }).expect(201);
  });

  it('says so honestly when Clerk can’t be reached', async () => {
    clerk.down = true;
    await ask().expect(503);
    expect(await Closure.countDocuments()).toBe(0);
  });

  it('stops for open work, and names it', async () => {
    const work: [string, () => Promise<unknown>][] = [
      ['invoice', () => invoice()],
      ['project', () => Project.create({ clerkUserId: me, name: 'Site', status: 'build' })],
      ['plan', () => Retainer.create({ clientId: me, clientName: 'Alex', clientEmail: 'a@example.com', title: 'Care', lines: [{ description: 'Care', quantity: 1, unitAmount: 5 }], dayOfMonth: 1, status: 'active' })],
      ['meeting', () => Meeting.create({ clerkUserId: me, email: 'a@example.com', title: 'Call', status: 'confirmed', startsAt: later(2) })],
      ['team', () => Membership.create({ ownerId: me, memberId: 'user_mate', email: 'mate@example.com' })],
    ];
    for (const [, make] of work) await make();
    const seen = (await request(app).get('/api/me/closure').set(as())).body.data.blockers;
    expect(seen.map((b: any) => b.kind)).toEqual(work.map(([k]) => k));
    const r = await ask().expect(409);
    expect(r.body.error).toMatchObject({ code: 'open_work' });
    expect(await Closure.countDocuments()).toBe(0);
  });

  it('is not stopped by finished work, and never mentions a pitch or a draft', async () => {
    await Promise.all([invoice({ status: 'paid' }), invoice({ status: 'draft' }), Project.create({ clerkUserId: me, name: 'Done', status: 'launched' }), Project.create({ clerkUserId: me, name: 'Secret', status: 'pitch' }),
      Meeting.create({ clerkUserId: me, email: 'a@example.com', title: 'Past', status: 'confirmed', startsAt: later(-3) })]);
    expect((await request(app).get('/api/me/closure').set(as())).body.data.blockers).toEqual([]);
    await ask().expect(201);
  });

  it('only ever touches the person asking', async () => {
    login('user_other');
    await request(app).post('/api/me/closure').set(as()).send({ password: 'right-pass', clerkUserId: 'user_other' }).expect(422);
    await request(app).post('/api/me/closure?clientId=user_other').set(as()).send({ password: 'right-pass' }).expect(201);
    expect((await Closure.find().lean()).map((c) => c.clerkUserId)).toEqual([me]);
    await request(app).get('/api/projects').set(as('user_other')).expect(200);
  });

  it('is not for staff or strangers', async () => {
    login('staff_1', { role: 'admin' });
    await request(app).post('/api/me/closure').set(staff).send({ password: 'right-pass' }).expect(403);
    await request(app).post('/api/me/closure').send({ password: 'right-pass' }).expect(401);
    expect(await Closure.countDocuments()).toBe(0);
  });

  it('lets a team member go without touching the team’s account', async () => {
    login('user_owner');
    await Project.create({ clerkUserId: 'user_owner', name: 'Team site', status: 'build' });
    await Membership.create({ ownerId: 'user_owner', memberId: me, email: `${me}@example.com` });
    await ask().expect(201);
    expect((await request(app).post('/api/team/transfer').set(as('user_owner')).send({ memberId: me })).body.error.code).toBe('closing');
    await runClosures(later(30));
    expect(await Membership.countDocuments()).toBe(0);
    expect((await request(app).get('/api/projects').set(as('user_owner'))).body.data).toHaveLength(1);
  });

  it('stops reminders and lets nobody join meanwhile', async () => {
    const guest = login('user_guest');
    const inv = await Invitation.create({ ownerId: me, email: 'user_guest@example.com', invitedBy: me, sentAt: new Date(), expiresAt: later(5) });
    await ask().expect(201);
    expect(await notify({ to: 'x@example.com', recipientId: me, template: 'status', data: {}, dedupeKey: 'k' })).toMatchObject({ status: 'skipped' });
    await request(app).post(`/api/team/invites/${inv.id}/accept`).set(as(guest)).send({}).expect(410);
  });
});

describe('keeping it', () => {
  it('works until the last day, and gives everything back', async () => {
    await Project.create({ clerkUserId: me, name: 'Done', status: 'launched' });
    await ask().expect(201);
    await age(29);
    await request(app).delete('/api/me/closure').set(as()).expect(204);
    await request(app).delete('/api/me/closure').set(as()).expect(204);
    expect((await request(app).get('/api/projects').set(as())).body.data).toHaveLength(1);
    expect(await runClosures(later(200))).toBe('');
    expect(clerk.people.get(me).banned).toBeUndefined();
  });

  it('is too late on day 30, even before the job has run', async () => {
    await ask().expect(201);
    await age(30);
    expect((await request(app).delete('/api/me/closure').set(as()).expect(403)).body.error.code).toBe('account_closed');
    for (const url of ['/api/me', '/api/projects', '/api/invoices']) expect((await request(app).get(url).set(as())).body.error.code).toBe('account_closed');
  });
});

describe('locking and clearing', () => {
  it('locks on day 30, once, and not before', async () => {
    await ask().expect(201);
    mail.length = 0;
    expect(await runClosures(later(29))).toBe('');
    expect(await runClosures(later(30))).toBe('locked 1; cleared 0');
    expect(clerk.people.get(me).banned).toBe(true);
    expect(await runClosures(later(31))).toBe('');
    expect(mail.map((m) => m.template)).toEqual(['account-closed']);
  });

  it('locks here even while Clerk is down, then finishes when it is back', async () => {
    await ask().expect(201);
    clerk.down = true;
    await expect(runClosures(later(30))).rejects.toThrow('could not be closed');
    expect((await request(app).get('/api/me').set(as())).body.error.code).toBe('account_closed');
    clerk.down = false;
    expect(await runClosures(later(30.1))).toBe('locked 1; cleared 0');
  });

  it('one account failing does not hold up another', async () => {
    const other = login('user_z');
    await ask().expect(201); await ask({ password: 'right-pass' }, other).expect(201);
    Object.defineProperty(clerk.people.get(me), 'banned', { set() { throw Object.assign(new Error('x'), { status: 500 }); }, get() { return undefined; }, configurable: true });
    await expect(runClosures(later(30))).rejects.toThrow('1 account could');
    expect(clerk.people.get(other).banned).toBe(true);
  });

  it('tells the team about work added after they asked, and still locks', async () => {
    await ask().expect(201);
    await invoice({ number: 'HX-LATE' });
    await runClosures(later(30));
    expect((await Notification.findOne({ title: /is closed/ }))!.body).toContain('HX-LATE');
  });

  it('clears contact details on day 80, keeps the business records, and never lets a new sign-up back in', async () => {
    const email = `${me}@example.com`;
    await Onboarding.create({ clerkUserId: me, answers: { org: 'Coastline', desc: 'Hotel', contact: 'Alex M', email, cc: 'b@example.com' }, details: { meetPlace: 'My house' } });
    await Promise.all([invoice({ status: 'paid', number: 'HX-KEEP' }), Project.create({ clerkUserId: me, name: 'Done', status: 'launched' }), Client.create({ name: 'Coastline', email, phone: '876', linkedTo: me, createdBy: 's' }),
      Testimonial.create({ clerkUserId: me, rating: 5, quote: 'x', name: 'Alex', by: me, agreedAt: new Date() }), Preference.create({ clerkUserId: me }), DeviceToken.create({ token: 't', clerkUserId: me, platform: 'ios' }), Subscriber.create({ email, clerkUserId: me })]);
    await ask().expect(201);
    await runClosures(later(30));
    expect(await runClosures(later(79))).toBe('');
    expect(clerk.people.has(me)).toBe(true);
    expect(await runClosures(later(80))).toBe('locked 0; cleared 1');
    expect(await runClosures(later(81))).toBe('');

    expect(clerk.people.has(me)).toBe(false);
    expect(Object.fromEntries((await Onboarding.findOne({ clerkUserId: me }))!.answers as any)).toEqual({ org: 'Coastline', desc: 'Hotel' });
    expect(Object.fromEntries((await Onboarding.findOne({ clerkUserId: me }))!.details as any)).toEqual({});
    const c = (await Client.findOne({ linkedTo: me }))!;
    expect([c.name, c.email, c.phone]).toEqual(['Coastline', undefined, undefined]);
    for (const M of [Testimonial, Preference, DeviceToken, Subscriber] as any[]) expect(await M.countDocuments({ clerkUserId: me })).toBe(0);
    expect(await Invoice.countDocuments({ number: 'HX-KEEP' })).toBe(1);
    expect(await Project.countDocuments({ clerkUserId: me })).toBe(1);

    // Staff still see who it was.
    expect((await request(app).get(`/api/staff/clients/${me}`).set(staff)).body.data).toMatchObject({ name: 'Alex, Coastline', closure: { state: 'cleared' } });
    // The same email signs up again: a new, empty account.
    login('user_again', { email });
    expect((await request(app).get('/api/me').set(as('user_again'))).body.data).toMatchObject({ onboarding: 'none' });
    expect((await request(app).get('/api/projects').set(as('user_again'))).body.data).toEqual([]);
    // An old session, if one survived, is still refused.
    expect((await request(app).get('/api/me').set(as())).body.error.code).toBe('account_closed');
  });

  it('finishes a clearing that Clerk interrupted', async () => {
    await ask().expect(201);
    await runClosures(later(30));
    clerk.down = true;
    await expect(runClosures(later(80))).rejects.toThrow();
    expect((await Closure.findOne())!.state).toBe('closed');
    clerk.down = false;
    expect(await runClosures(later(81))).toBe('locked 0; cleared 1');
  });
});
