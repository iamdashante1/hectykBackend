import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  type Req = { header: (n: string) => string | undefined; principal?: { clerkUserId: string; role: string } };
  type Next = (e?: unknown) => void;
  const pass = (_q: unknown, _s: unknown, next: Next) => next();
  return {
    clerkConfigured: true, authenticate: pass, optionalAuth: pass, ownerOrStaff: pass,
    requireAuth: (req: Req, _s: unknown, next: Next) => {
      const id = req.header('x-test-user');
      if (!id) return next(unauthorized());
      req.principal = { clerkUserId: id, role: req.header('x-test-role') ?? 'client' };
      next();
    },
    requireRole: (...roles: string[]) => (req: Req, _s: unknown, next: Next) => (roles.includes(req.principal?.role ?? '') ? next() : next(forbidden())),
  };
});
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {}, isOnboarded: async () => false, searchUsers: async () => [], inviteUser: async () => 'sent',
  getUserEmail: async (id: string) => (id === 'user_nomail' ? null : `${id}@example.com`), describeUsers: async () => ({}),
}));
let event: unknown;
vi.mock('@clerk/express/webhooks', () => ({ verifyWebhook: async () => event }));
// Resend stand-in: keeps what would have gone out.
interface Mail { to: string; subject: string; html: string; text: string; headers?: Record<string, string> }
const batches: Mail[][] = [], singles: Mail[] = [];
let down = false;
vi.mock('resend', () => ({ Resend: class {
  emails = { send: async (m: Mail) => { singles.push(m); return { data: { id: 'x' }, error: null }; } };
  batch = { send: async (m: Mail[]) => { if (down) return { data: null, error: { message: 'down' } }; batches.push(m); return { data: { data: m.map(() => ({ id: 'x' })) }, error: null }; } };
} }));

let mongod: MongoMemoryServer, app: import('express').Express;
type Models = typeof import('../models/Subscriber.js');
let Subscriber: Models['Subscriber'], NewsletterIssue: Models['NewsletterIssue'], svc: typeof import('../services/newsletter.js');
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  Object.assign(process.env, { MONGODB_URI: mongod.getUri(), CLERK_WEBHOOK_SIGNING_SECRET: 'whsec_test', RESEND_API_KEY: 're_test', EMAIL_FROM: 'Hectyk <hello@hectyk.test>', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  ({ Subscriber, NewsletterIssue } = await import('../models/Subscriber.js'));
  svc = await import('../services/newsletter.js');
  await Subscriber.init();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(async () => { batches.length = 0; singles.length = 0; down = false; await Promise.all([Subscriber.deleteMany({}), NewsletterIssue.deleteMany({}), mongoose.connection.collection('notifications').deleteMany({}), mongoose.connection.collection('preferences').deleteMany({})]); });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'team' }, client = { 'x-test-user': 'user_a' };
const base = '/api/staff/newsletter';
const full = {
  subject: 'Hello', headline: 'One <b>job</b>', body: 'First paragraph, long enough.\n\n# A heading\n\nHere are three things:\n\n> A quote', hostLine: 'Hi there', host: 'sol',
  tipTitle: 'Try it', tipSteps: ['Do this', 'Then that'], question: 'Why?', answer: 'Because.\n\nReally.', links: [{ title: 'Read me', text: 'Short', url: 'https://example.com/a' }], ask: 'And you?', ps: 'Bye',
};
const post = (path: string, body: object = {}) => request(app).post(base + path).set(staff).send(body);
const create = async (b: object = full) => (await post('/issues', b).expect(201)).body.data as { _id: string; viewUrl: string };
const settled = (id: string) => vi.waitFor(async () => { const i = await NewsletterIssue.findById(id); expect(i!.status).not.toBe('sending'); return i!; }, { timeout: 5000 });
const seed = () => Subscriber.create([{ email: 'site@example.com' }, { email: 'a@example.com', clerkUserId: 'user_a' }, { email: 'gone@example.com', clerkUserId: 'user_gone', status: 'unsubscribed' }]);
const path = (url: string) => { const u = new URL(url); return u.pathname + u.search; };

describe('writing an issue', () => {
  it('keeps drafts that are unfinished, and only staff can touch them', async () => {
    const d = await create({ subject: 'Half' });
    expect((await request(app).put(`${base}/issues/${d._id}`).set(staff).send({ subject: 'Half', body: 'x' })).status).toBe(200);
    expect((await post(`/issues/${d._id}/send`)).status).toBe(422);
    expect((await request(app).post(`${base}/issues`).set(client).send(full)).status).toBe(403);
    expect((await request(app).delete(`${base}/issues/${d._id}`).set(client)).status).toBe(403);
    expect((await request(app).delete(`${base}/issues/${d._id}`).set(staff)).status).toBe(204);
  });
  it('refuses links that aren’t https and half-filled sections', async () => {
    expect((await post('/issues', { ctaUrl: 'javascript:alert(1)' })).status).toBe(422);
    expect((await post('/issues', { ctaUrl: 'https://a.example/"onclick=x' })).status).toBe(422);
    for (const b of [{ ...full, ctaLabel: 'Go' }, { ...full, answer: '' }, { ...full, tipSteps: [] }, { ...full, links: [{ title: 'x', url: '' }] }]) expect((await post('/test', b)).status, JSON.stringify(b)).toBe(422);
    expect((await post('/test', full)).body.data.sentTo).toBe('staff_1@example.com');
    expect(singles[0]!.subject).toBe('[Test] Hello');
  });
  it('shows a private preview, and the public page only once it is sent', async () => {
    await seed();
    const d = await create();
    expect((await request(app).get(`/api/newsletter/issues/${d._id}`)).status).toBe(404);
    expect((await request(app).get(`/api/newsletter/issues/${d._id}?key=nope`)).status).toBe(404);
    const page = await request(app).get(path(d.viewUrl)).expect(200);
    expect(page.text).toContain('One &lt;b&gt;job&lt;/b&gt;');
    expect(page.text).toContain('host-sol.png');
    expect(page.headers['x-robots-tag']).toBe('noindex');
    await post(`/issues/${d._id}/send`).expect(202); await settled(d._id);
    const pub = await request(app).get(`/api/newsletter/issues/${d._id}`).expect(200);
    expect(pub.text).not.toMatch(/Unsubscribe|@example\.com/);
  });
});

describe('sending', () => {
  it('reaches everyone subscribed, each with their own unsubscribe link and reason', async () => {
    await seed();
    const d = await create();
    await post(`/issues/${d._id}/send`).expect(202);
    const i = await settled(d._id);
    expect([i.status, i.number, i.accepted, i.recipients]).toEqual(['sent', 1, 2, 2]);
    const [site, a] = batches[0]!;
    expect([site!.to, a!.to]).toEqual(['site@example.com', 'a@example.com']);
    expect(site!.headers!['List-Unsubscribe']).not.toBe(a!.headers!['List-Unsubscribe']);
    expect(site!.text).toContain('subscribed to Hectyk’s newsletter'); expect(a!.text).toContain('Hectyk client account');
    for (const t of ['Issue 1 · ', 'Hi, it’s Sol.', 'A heading', 'Here are three things:', '1. Do this', 'P.S. Bye', 'Read online: https://api.example.com/api/newsletter/issues/']) expect(a!.text).toContain(t);
    expect(a!.html + a!.text).not.toMatch(/\{\{|undefined/);
    expect((await post(`/issues/${d._id}/send`)).status).toBe(409); // never twice
    expect((await request(app).put(`${base}/issues/${d._id}`).set(staff).send(full)).status).toBe(409);
    expect((await request(app).delete(`${base}/issues/${d._id}`).set(staff)).status).toBe(409);
  });
  it.each([['clients', ['a@example.com']], ['readers', ['site@example.com']]])('can go to %s only', async (audience, to) => {
    await seed();
    const d = await create({ ...full, audience });
    await post(`/issues/${d._id}/send`).expect(202); await settled(d._id);
    expect(batches.flat().map((m) => m.to)).toEqual(to);
  });
  it('leaves out sections that are empty, and picks a host by turn', async () => {
    await seed();
    const d = await create({ subject: 'Short', headline: 'Short one', body: 'Just a couple of sentences here.' });
    await post(`/issues/${d._id}/send`).expect(202);
    expect((await settled(d._id)).host).toBe('nimbus');
    expect(batches[0]![0]!.text).not.toMatch(/question we hear|Also worth|P\.S\.|In this issue|minute read/);
  });
  it('can be tried again when nothing went out', async () => {
    await seed(); down = true;
    const d = await create();
    await post(`/issues/${d._id}/send`).expect(202);
    expect((await settled(d._id)).status).toBe('failed');
    down = false;
    await post(`/issues/${d._id}/send`).expect(202);
    expect((await settled(d._id)).status).toBe('sent');
  });
  it('carries on after a restart without repeating anyone', async () => {
    const subs = await Subscriber.insertMany(Array.from({ length: 120 }, (_, n) => ({ email: `p${String(n).padStart(3, '0')}@example.com` })));
    const d = await create();
    await NewsletterIssue.collection.updateOne({ _id: new mongoose.Types.ObjectId(d._id) }, { $set: { status: 'sending', number: 1, accepted: 100, recipients: 120, cursor: String(subs[99]!._id), updatedAt: new Date(Date.now() - 3600_000) } });
    await svc.sendDueIssues();
    expect(batches.flat().map((m) => m.to)).toEqual(subs.slice(100).map((s) => s.email));
    expect((await NewsletterIssue.findById(d._id))!.accepted).toBe(120);
  });
});

describe('scheduling', () => {
  it('sends at its time, once, and can be taken off the schedule', async () => {
    await seed();
    const d = await create(), at = new Date(Date.now() + 5 * 60_000); // under the 10 minutes after which a send counts as stalled
    expect((await post(`/issues/${d._id}/schedule`, { sendAt: new Date(Date.now() - 1000) })).status).toBe(422);
    await post(`/issues/${d._id}/schedule`, { sendAt: at }).expect(200);
    expect((await request(app).put(`${base}/issues/${d._id}`).set(staff).send({ subject: '' })).status).toBe(422); // must stay complete
    await svc.sendDueIssues(); expect(batches).toHaveLength(0);
    await post(`/issues/${d._id}/unschedule`).expect(200);
    await svc.sendDueIssues(new Date(at.getTime() + 1000)); expect(batches).toHaveLength(0);
    await post(`/issues/${d._id}/schedule`, { sendAt: at }).expect(200);
    await Promise.all([svc.sendDueIssues(new Date(at.getTime() + 1000)), svc.sendDueIssues(new Date(at.getTime() + 1000))]);
    await svc.sendDueIssues(new Date(at.getTime() + 2000));
    expect(batches).toHaveLength(1);
  });
});

describe('client accounts', () => {
  const hook = (type: string, data: object) => { event = { type, data }; return request(app).post('/api/webhooks/clerk').send('{}').expect(204); };
  const user = (id: string, email: string, extra: object = {}) => ({ id, first_name: 'Al', primary_email_address_id: 'e', email_addresses: [{ id: 'e', email_address: email, verification: { status: 'verified' } }], public_metadata: {}, ...extra });
  it('are subscribed when created; staff, and people who said no, are not', async () => {
    await Subscriber.create({ email: 'no@example.com', status: 'unsubscribed' });
    await hook('user.created', user('user_1', 'New@example.com')); await hook('user.created', user('user_1', 'New@example.com'));
    await hook('user.created', user('user_2', 'no@example.com'));
    await hook('user.created', user('user_3', 'crew@example.com', { public_metadata: { role: 'team' } }));
    const rows = await Subscriber.find().sort({ email: 1 }).lean();
    expect(rows.map((r) => [r.email, r.status, r.clerkUserId])).toEqual([['new@example.com', 'subscribed', 'user_1'], ['no@example.com', 'unsubscribed', 'user_2']]);
  });
  it('keep their subscription when their address changes, and lose it with the account', async () => {
    await hook('user.created', user('user_1', 'old@example.com'));
    await hook('user.updated', user('user_1', 'fresh@example.com'));
    expect((await Subscriber.find().lean()).map((r) => r.email)).toEqual(['fresh@example.com']);
    await hook('user.deleted', { id: 'user_1' });
    expect(await Subscriber.countDocuments()).toBe(0);
  });
  it('switch the emails in Settings, in step with the unsubscribe link', async () => {
    const prefs = async () => (await request(app).get('/api/preferences').set(client)).body.data;
    const put = (b: object, who: Record<string, string> = client) => request(app).put('/api/preferences').set(who).send(b);
    expect(await prefs()).toBeNull();
    expect((await put({ emails: { newsletter: true } })).body.data.emails.newsletter).toBe(true);
    const sub = (await Subscriber.findOne({ clerkUserId: 'user_a' }))!;
    expect(sub.email).toBe('user_a@example.com');
    await request(app).post(path(svc.unsubscribeUrl(sub.id))).expect(200);
    expect((await prefs()).emails.newsletter).toBe(false);
    expect((await put({ emails: { meetings: false } })).body.data.emails).toMatchObject({ newsletter: false, meetings: false, updates: true });
    expect((await put({ emails: { newsletter: true } }, { 'x-test-user': 'user_nomail' })).status).toBe(422);
    expect(await Subscriber.countDocuments()).toBe(1);
  });
  it('hear about an issue in the bell unless they turned that off, whatever their email choice', async () => {
    await seed();
    await Subscriber.create({ email: 'q@example.com', clerkUserId: 'user_quiet' });
    await request(app).put('/api/preferences').set({ 'x-test-user': 'user_quiet' }).send({ inbox: { newsletter: false } }).expect(200);
    const d = await create();
    await post(`/issues/${d._id}/send`).expect(202); await settled(d._id);
    const bells = async (id: string) => (await request(app).get('/api/notifications').set({ 'x-test-user': id })).body.data as { url: string }[];
    await vi.waitFor(async () => expect(await bells('user_a')).toHaveLength(1));
    expect((await bells('user_a'))[0]!.url).toBe(`https://api.example.com/api/newsletter/issues/${d._id}`);
    expect(await bells('user_gone')).toHaveLength(1); expect(await bells('user_quiet')).toHaveLength(0);
  });
});
