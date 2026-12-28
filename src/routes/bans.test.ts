import legalJson from '../catalog/legal.json' with { type: 'json' };
import { readFileSync } from 'node:fs';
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
const { Project } = await import('../models/Work.js');
const { Invoice } = await import('../models/Invoice.js');
const { Notification } = await import('../models/Desk.js');
const { Membership, Invitation } = await import('../models/Team.js');
const { Client } = await import('../models/Admin.js');
const { Ban } = await import('../models/Ban.js');
const { Quote } = await import('../models/Quote.js');
const { Approval } = await import('../models/Approval.js');
const { Contract, AuditEvent } = await import('../models/Admin.js');
const { Inquiry } = await import('../models/Inquiry.js');
const { OfferHold } = await import('../models/Offer.js');
const { hashToken, newLinkToken } = await import('../lib/tokens.js');
const { banIfKnown, hashEmail } = await import('../services/bans.js');
const { runClosures } = await import('../services/closure.js');
const { notify } = await import('../services/notify.js');

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const DAY = 864e5;
const later = (days: number) => new Date(Date.now() + days * DAY);
let n = 0, me = '';
const login = (id: string, o: Partial<Login> = {}) => { clerk.people.set(id, { id, password: 'right-pass', email: `${id}@example.com`, first: 'Alex', ...o }); return id; };
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  clerk.people.clear(); clerk.down = false; mail.length = 0;
  me = login(`user_${++n}`); // a new person each time, so the limit on tries starts again
});
const as = (id = me) => ({ 'x-test-user': id });
const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const invoice = (o = {}) => Invoice.create({ number: `HX-${++n}`, clerkUserId: me, clientName: 'Alex', clientEmail: `${me}@example.com`, currency: 'JMD', lineItems: [{ description: 'Site', quantity: 1, unitAmount: 1000 }], total: 1000, status: 'issued' as const, ...o });
const ban = (id = me, body: object = { reason: 'Unpaid invoices', note: 'Called twice' }) => request(app).put(`/api/staff/clients/${id}/ban`).set(staff).send(body);
const lift = (id = me) => request(app).delete(`/api/staff/clients/${id}/ban`).set(staff);
const project = () => Project.create({ clerkUserId: me, name: 'Site', status: 'build' });
const join = (memberId: string, o = {}) => Membership.create({ ownerId: me, memberId, email: `${memberId}@example.com`, ...o });
const code = async (r: PromiseLike<request.Response>) => (await r).body.error?.code;

/** Every route in the API, read from the source, so one added later is checked too. */
function allRoutes() {
  const dir = new URL('.', import.meta.url), appSrc = readFileSync(new URL('../app.ts', dir), 'utf8'), out: [method: string, url: string][] = [];
  const files = new Map([...appSrc.matchAll(/import \{([^}]+)\} from '\.\/routes\/([\w-]+)\.js'/g)].flatMap((m) => m[1]!.split(',').map((x) => [x.trim(), m[2]!] as const)));
  for (const [, mount, name] of appSrc.matchAll(/app\.use\('(\/api[^']*)', (\w+Router)\)/g))
    for (const [, method, path] of readFileSync(new URL(`./${files.get(name!)}.ts`, dir), 'utf8').matchAll(new RegExp(`${name}\\.(get|post|put|patch|delete)\\('([^']*)'`, 'g')))
      out.push([method!, `${mount}${path === '/' ? '' : path}`.replace(/:\w+/g, '0123456789abcdef01234567')]);
  return out;
}

describe('a banned client', () => {
  it('is refused on every route except hearing about it and reading what they owe', async () => {
    await ban().expect(201);
    const routes = allRoutes();
    expect(routes.length).toBeGreaterThan(150);
    // Open to anyone, signed in or not. Each one that matters has its own test below.
    const open = /^\/api\/(webhooks|testimonials|flags|offers|inquiries|newsletter|sign|proposal|proposal-pdf|review|meeting-calendar|client-errors|catalog|referrals\/check|legal\/versions)(\/|$)/;
    const through: string[] = [];
    for (const [method, url] of routes.filter(([, u]) => !open.test(u))) {
      const r = await (request(app) as any)[method](url).set(as()).send(method === 'get' ? undefined : {});
      if (r.body?.error?.code !== 'account_banned') through.push(`${method} ${url}`);
    }
    expect(through.sort()).toEqual(['get /api/invoices', 'get /api/invoices/0123456789abcdef01234567', 'get /api/me']);
  }, 60_000);

  it('is told why, and sees only what they owe', async () => {
    const owed = await invoice(), paid = await invoice({ status: 'paid' }), draft = await invoice({ status: 'draft' }), other = await invoice({ clerkUserId: 'someone' });
    await ban().expect(201);
    const got = (await request(app).get('/api/me').set(as()).expect(200)).body.data;
    expect(got).toMatchObject({ invoices: true, ban: { whole: true, reason: 'Unpaid invoices' } });
    expect(JSON.stringify(got)).not.toContain('Called twice'); // the private note
    expect((await request(app).get('/api/invoices').set(as())).body.data.map((i: any) => i.number)).toEqual([owed.number]);
    const { PaymentDetails } = await import('../models/PaymentDetails.js');
    await PaymentDetails.create({ bank: 'Test Bank', accountName: 'Hectyk Test', accountNumber: '0001234567', accountType: 'Savings', changedBy: 'x' });
    expect((await request(app).get(`/api/invoices/${owed.id}`).set(as()).expect(200)).body.data.payTo).toMatchObject({ accountNumber: '0001234567' }); // they still need to know where to pay
    await PaymentDetails.deleteMany({});
    for (const i of [paid, draft, other]) await request(app).get(`/api/invoices/${i.id}`).set(as()).expect(404);
  });

  it('takes effect on the very next request, and lifting puts everything back', async () => {
    await project();
    const before = (await request(app).get('/api/projects').set(as()).expect(200)).body.data;
    await ban().expect(201);
    expect(await code(request(app).get('/api/projects').set(as()))).toBe('account_banned');
    expect((await lift().expect(200)).body.data.lifted).toBe(true);
    expect((await request(app).get('/api/projects').set(as()).expect(200)).body.data).toEqual(before);
    expect((await request(app).get('/api/me').set(as())).body.data.ban).toBeUndefined();
    expect((await lift().expect(200)).body.data.lifted).toBe(false); // twice does no harm
  });

  it('locks out the whole team with the owner, without showing them the reason or the invoices', async () => {
    const mate = login('mate'); await join(mate, { canBill: true }); await invoice();
    await ban().expect(201);
    const got = (await request(app).get('/api/me').set(as(mate)).expect(200)).body.data;
    expect(got).toMatchObject({ invoices: false, ban: { whole: true, reason: '' } });
    for (const url of ['/api/invoices', '/api/projects', '/api/team']) expect([url, await code(request(app).get(url).set(as(mate)))]).toEqual([url, 'account_banned']);
  });

  it('stops only the one person when a team member is banned', async () => {
    const mate = login('mate'), other = login('other'); await join(mate, { canBill: true }); await join(other);
    await ban(mate).expect(201);
    expect((await request(app).get('/api/me').set(as(mate))).body.data).toMatchObject({ invoices: false, ban: { whole: false, reason: 'Unpaid invoices' } });
    expect(await code(request(app).get('/api/invoices').set(as(mate)))).toBe('account_banned');
    for (const id of [me, other]) await request(app).get('/api/projects').set(as(id)).expect(200);
    expect(await code(request(app).post('/api/team/transfer').set(as()).send({ memberId: mate }))).toBe('suspended');
    expect(await Membership.exists({ memberId: mate })).toBeTruthy(); // still on the team for when it's lifted
  });
});

describe('ways round a ban', () => {
  it('knows the same address on a new account, whoever hears of it first, and lifts both together', async () => {
    await ban().expect(201);
    const again = login('again', { email: `${me.toUpperCase()}@Example.com` });
    expect((await request(app).get('/api/me').set(as(again))).body.data).toMatchObject({ ban: { whole: true, reason: 'Unpaid invoices' } });
    expect(await code(request(app).get('/api/projects').set(as(again)))).toBe('account_banned');
    expect(await Promise.all([banIfKnown('third', `${me}@example.com`), banIfKnown('third', `${me}@example.com`)])).toEqual([true, true]);
    await lift(again).expect(200);
    expect(await Ban.countDocuments()).toBe(0);
  });

  it('follows a banned person to a new address, and leaves everyone else alone', async () => {
    await ban().expect(201);
    expect(await banIfKnown(me, 'new@example.com')).toBe(true);
    expect(await banIfKnown('newer', 'new@example.com')).toBe(true);
    expect(await banIfKnown('stranger', 'stranger@example.com')).toBe(false);
  });

  it('can’t be invited to another team, and nobody can join theirs', async () => {
    const boss = login('boss'), guest = login('guest');
    await Invitation.create({ ownerId: me, email: 'guest@example.com', invitedBy: me, status: 'pending', sentAt: new Date(), expiresAt: later(5), sends: 1 });
    await ban().expect(201);
    expect(await code(request(app).post('/api/team/invites').set(as(boss)).send({ email: `${me}@example.com` }))).toBe('cannot_invite');
    expect((await request(app).get('/api/me').set(as(guest))).body.data.invitation).toBeUndefined();
    const i = (await Invitation.findOne({ ownerId: me }))!;
    await request(app).post(`/api/team/invites/${i.id}/accept`).set(as(guest)).expect(410);
  });

  it('tags their enquiry and sends no reply or promo, and refuses a quote', async () => {
    await ban().expect(201); mail.length = 0;
    const words = { name: 'Alex', email: `${me}@example.com`, message: 'Hello again, can we talk?', consent: true };
    await request(app).post('/api/inquiries').send(words).expect(201);
    expect((await Inquiry.findOne())!.banned).toBe(true);
    expect((await Notification.findOne({ title: /enquiry/ }))!.title).toContain('(banned)');
    expect(mail.map((m) => m.to)).toEqual(['team@app.test']);
    expect(await OfferHold.countDocuments()).toBe(0);
    const quote = { tierId: 'essential', items: [], name: 'Alex', email: `${me}@example.com`, consent: true };
    expect(await code(request(app).post('/api/quotes').send(quote))).toBe('account_banned');
    expect(await code(request(app).post('/api/quotes').set(as()).send({ ...quote, email: 'else@example.com' }))).toBe('account_banned');
    expect(await Quote.countDocuments()).toBe(0);
    await request(app).post('/api/inquiries').send({ ...words, email: 'nice@example.com' }).expect(201);
    expect((await Inquiry.findOne({ email: 'nice@example.com' }))!.banned).toBeUndefined();
  });

  it('refuses the links in emails already sent, and lets them work again after', async () => {
    const contact = { name: 'Alex', email: `${me}@example.com` }, link = () => newLinkToken();
    const q = link(), r = link(), c = link();
    const line = { kind: 'tier' as const, id: 'essential', unit: 'project', name: 'Site', qty: 1, unitPrice: 1000, lineTotal: 1000, billing: 'one-time' as const };
    const quote = await Quote.create({ number: 'Q-1', clerkUserId: me, contact, status: 'proposed', tierId: 'essential', catalogVersion: 1, lines: [line], oneTimeTotal: 1000, monthlyTotal: 0, viewTokenHash: q.hash, viewTokenExpiresAt: later(5), versions: [{ n: 1, tierId: 'essential', catalogVersion: 1, lines: [line], oneTimeTotal: 1000, monthlyTotal: 0, sentAt: new Date(), validUntil: later(5) }] });
    const p = await project();
    const a = await Approval.create({ clerkUserId: me, projectId: p.id, kind: 'design-review', title: 'Home page', previewUrl: 'https://x.test', sentTo: contact.email, tokenHash: r.hash, tokenExpiresAt: later(5), words: 'w' });
    const k = await Contract.create({ clientId: me, title: 'Agreement', status: 'sent', signer: contact, signTokenHash: c.hash, signTokenExpiresAt: later(5) });
    await ban().expect(201);
    const sign = { typedName: 'Alex Morgan', agree: 'yes', terms: legalJson.version };
    for (const url of [`/api/proposal/${q.token}`, `/api/review/${r.token}/approve`, `/api/sign/${c.token}`]) expect([url.split('/')[2], (await request(app).post(url).type('form').send(sign)).status]).toEqual([url.split('/')[2], 403]);
    for (const url of [`/api/proposal/${q.token}`, `/api/review/${r.token}`, `/api/sign/${c.token}`]) expect((await request(app).get(url)).text).toContain('suspended');
    expect([(await Quote.findById(quote.id))!.status, (await Approval.findById(a.id))!.status, (await Contract.findById(k.id))!.status]).toEqual(['proposed', 'pending', 'sent']);
    await lift().expect(200);
    await request(app).get(`/api/proposal/${q.token}`).expect(200);
    // Once accepted, their copy opens even while banned.
    await request(app).post(`/api/proposal/${q.token}`).type('form').send(sign).expect(200);
    await ban().expect(201);
    expect((await request(app).get(`/api/proposal/${q.token}`).expect(200)).text).toContain('You accepted');
    expect(hashToken(q.token)).toBe(q.hash);
  });
});

describe('emails to a banned client', () => {
  it('stop, except what they owe, signing in, and the ban itself', async () => {
    const mate = login('mate'); await join(mate, { canBill: true });
    await ban().expect(201);
    expect(mail).toMatchObject([{ to: `${me}@example.com`, template: 'account-suspended', data: { reason_note: 'Unpaid invoices' } }]);
    expect(JSON.stringify(mail)).not.toContain('Called twice');
    const send = async (template: string, to = `${me}@example.com`, recipientId?: string) => (await notify({ to, template, data: {}, dedupeKey: `${template}-${++n}`, recipientId })).status;
    for (const t of ['status', 'meeting-reminder', 'feedback', 'proposal', 'welcome', 'support-out', 'thank-you']) expect([t, await send(t)]).toEqual([t, 'skipped']);
    for (const t of ['invoice', 'overdue', 'due-soon', 'paid', 'refund', 'verify', 'reset']) expect([t, await send(t)]).toEqual([t, 'accepted']);
    expect(await send('status', 'mate@example.com', mate)).toBe('skipped');
    expect(await send('invoice', 'mate@example.com', mate)).toBe('skipped');
    expect(await send('status', 'nice@example.com')).toBe('accepted');
    mail.length = 0;
    await lift().expect(200);
    expect(mail).toMatchObject([{ template: 'account-restored' }]);
    expect(await send('status')).toBe('accepted');
  });
});

describe('banning, for staff', () => {
  it('is for admins, never for staff accounts or yourself', async () => {
    const team = { 'x-test-user': 'staff_2', 'x-test-role': 'team' };
    for (const m of ['get', 'put', 'delete'] as const) await request(app)[m](`/api/staff/clients/${me}/ban`).set(team).send(m === 'put' ? {} : undefined).expect(403);
    login('worker', { role: 'team' }); login('staff_1', { role: 'admin' });
    expect(await code(ban('worker'))).toBe('staff_account');
    expect(await code(ban('staff_1'))).toBe('self');
    await ban('nobody').expect(404);
    expect(await Ban.countDocuments()).toBe(0);
  });

  it('twice changes the wording, and tells them only once', async () => {
    await ban().expect(201);
    expect((await ban(me, { reason: 'Something else' }).expect(200)).body.data).toMatchObject({ reason: 'Something else' });
    expect(await Ban.countDocuments()).toBe(1);
    expect(mail.filter((m) => m.template === 'account-suspended')).toHaveLength(1);
    expect((await AuditEvent.find({ entityId: me }).sort({ createdAt: 1 })).map((a) => a.action)).toEqual(['account.ban', 'account.ban.edit']);
    await lift(); await ban().expect(201); // a new ban is a new email
    expect(mail.filter((m) => m.template === 'account-suspended')).toHaveLength(2);
  });

  it('shows what is open first, and changes none of it', async () => {
    const p = await project(), i = await invoice(); await join(login('mate'));
    const seen = (await request(app).get(`/api/staff/clients/${me}/ban`).set(staff).expect(200)).body.data;
    expect(seen).toMatchObject({ ban: null, team: 1, member: false });
    expect(seen.open.map((o: any) => o.kind).sort()).toEqual(['invoice', 'project']);
    await ban().expect(201);
    expect((await Project.findById(p.id))!.status).toBe(p.status);
    expect((await Invoice.findById(i.id))!.status).toBe('issued');
    expect((await request(app).get(`/api/staff/clients/${me}`).set(staff)).body.data.ban).toMatchObject({ reason: 'Unpaid invoices', note: 'Called twice' });
    expect((await request(app).get('/api/staff/clients').set(staff)).body.data.find((c: any) => c.id === me).banned).toBe(true);
  });

  it('works for a client without an account, and stops them opening one', async () => {
    const c = await Client.create({ name: 'Local Ltd', email: 'local@example.com', createdBy: 'staff_1' }), id = `local_${c.id}`;
    await ban(id).expect(201);
    const fresh = login('fresh', { email: 'local@example.com' });
    expect((await request(app).get('/api/me').set(as(fresh))).body.data.ban).toBeTruthy();
    expect((await Client.findById(c.id))!.linkedTo).toBeUndefined(); // nothing was handed over
    expect(await code(request(app).post(`/api/staff/clients/${id}/link`).set(staff).send({ clerkUserId: login('spare') }))).toBe('client_banned');
  });

  it('doesn’t stop a deletion they had asked for, and outlasts it without keeping their address', async () => {
    await Closure.create({ clerkUserId: me, name: 'Alex', closesAt: later(-1), clearsAt: later(-1) });
    await ban().expect(201);
    await runClosures(); await runClosures();
    expect((await Closure.findOne({ clerkUserId: me }))!.state).toBe('cleared');
    const kept = (await Ban.findOne({ clerkUserId: me }))!;
    expect(JSON.stringify(kept)).not.toContain('example.com');
    expect(kept.emailHashes).toEqual([hashEmail(`${me}@example.com`)]);
    expect((await request(app).get('/api/me').set(as(login('back', { email: `${me}@example.com` })))).body.data.ban).toBeTruthy();
  });
});
