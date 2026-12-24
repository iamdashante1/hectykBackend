import { createHmac } from 'node:crypto';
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
    clerkConfigured: false, authenticate: pass, optionalAuth: pass, ownerOrStaff: pass,
    requireAuth: (req: Req, _s: unknown, next: Next) => { const id = req.header('x-test-user'); if (!id) return next(unauthorized()); req.principal = { clerkUserId: id, role: req.header('x-test-role') ?? 'client' }; next(); },
    requireRole: (...roles: string[]) => (req: Req, _s: unknown, next: Next) => (roles.includes(req.principal?.role ?? '') ? next() : next(forbidden())),
  };
});
vi.mock('../services/identity.js', () => ({ setOnboarded: async () => {}, isOnboarded: async () => false, searchUsers: async () => [], inviteUser: async () => 'sent', getUserEmail: async (id: string) => `${id}@example.com`, describeUsers: async () => ({}) }));
interface Mail { from: string; to: string; replyTo?: string; subject: string; tags?: { name: string; value: string }[] }
const mails: Mail[] = [], batches: Mail[][] = [];
const kept = new Map<string, Mail>();
let refuse = '', n = 0;
vi.mock('resend', () => ({ Resend: class {
  emails = { send: async (m: Mail) => { if (refuse) return { data: null, error: { message: refuse } }; mails.push(m); const id = `re_${++n}`; kept.set(id, m); return { data: { id }, error: null }; },
    get: async (id: string) => { const m = kept.get(id); return m ? { data: { ...m, reply_to: m.replyTo ? [m.replyTo] : null }, error: null } : { data: null, error: { name: 'not_found', message: 'Email not found' } }; } };
  batch = { send: async (m: Mail[]) => { batches.push(m); return { data: { data: m.map(() => ({ id: 'x' })) }, error: null }; } };
} }));

const SECRET = `whsec_${Buffer.from('a-test-signing-secret').toString('base64')}`;
let mongod: MongoMemoryServer, app: import('express').Express;
let EmailLog: typeof import('../models/EmailLog.js')['EmailLog'], Subscriber: typeof import('../models/Subscriber.js')['Subscriber'], NewsletterIssue: typeof import('../models/Subscriber.js')['NewsletterIssue'];
let notify: typeof import('../services/notify.js')['notify'];
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  Object.assign(process.env, { MONGODB_URI: mongod.getUri(), RESEND_API_KEY: 're_test', RESEND_WEBHOOK_SECRET: SECRET, EMAIL_REPLY_TO: 'support@hectyk.com', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  ({ EmailLog } = await import('../models/EmailLog.js'));
  ({ Subscriber, NewsletterIssue } = await import('../models/Subscriber.js'));
  ({ notify } = await import('../services/notify.js'));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(async () => { mails.length = 0; batches.length = 0; refuse = ''; await Promise.all(['emaillogs', 'subscribers', 'newsletterissues', 'notifications', 'emailevents'].map((c) => mongoose.connection.collection(c).deleteMany({}))); });

let seq = 0;
const tell = (type: string, data: object, o: { id?: string; at?: number; secret?: string; tamper?: boolean } = {}) => {
  const body = JSON.stringify({ type, created_at: '2026-12-23T12:00:00.000Z', data }), id = o.id ?? `msg_${++seq}`, ts = String(Math.floor((o.at ?? Date.now()) / 1000));
  const sig = createHmac('sha256', Buffer.from((o.secret ?? SECRET).slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
  return request(app).post('/api/webhooks/resend').set({ 'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,AAAA v1,${sig}` }).send(o.tamper ? body.replace('data', 'dat4') : body);
};
const send = async (template = 'project-created', to = 'ann@example.com') => {
  await notify({ to, template, dedupeKey: `k-${++seq}`, data: { client_name: 'Ann', project_name: 'Site', project_url: 'https://hectyk.com/p', dashboard_url: 'https://hectyk.com/p', code: '123456', status: 'Design' } });
  const log = await EmailLog.findOne({ to }).sort({ _id: -1 }).lean();
  expect(log?.error).toBeUndefined();
  return log!.providerId!;
};
const bells = () => mongoose.connection.collection('notifications').find({ clerkUserId: 'staff' }).toArray();
const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'team' };

describe('what Resend tells us', () => {
  it('is believed only when signed, unchanged and recent', async () => {
    const d = { email_id: 'x', to: ['a@b.co'] };
    await tell('email.delivered', d, { secret: `whsec_${Buffer.from('other').toString('base64')}` }).expect(400);
    await tell('email.delivered', d, { tamper: true }).expect(400);
    await tell('email.delivered', d, { at: Date.now() - 20 * 60_000 }).expect(400);
    await request(app).post('/api/webhooks/resend').send({ type: 'email.delivered' }).expect(400);
    // Unknown emails and events are fine, or Resend would switch the webhook off.
    await tell('email.delivered', d).expect(204);
    await tell('contact.created', { id: 'c' }).expect(204);
    expect(await EmailLog.countDocuments()).toBe(0);
  });

  it('records delivery, and good news never hides bad', async () => {
    const id = await send();
    await tell('email.delivery_delayed', { email_id: id }).expect(204);
    await tell('email.delivered', { email_id: id }).expect(204);
    expect(await EmailLog.findOne({ providerId: id })).toMatchObject({ status: 'accepted', delivery: 'delivered' });
    await tell('email.complained', { email_id: id, to: ['ann@example.com'] }).expect(204);
    await tell('email.delivered', { email_id: id }).expect(204);
    expect((await EmailLog.findOne({ providerId: id }))!.delivery).toBe('complained');
  });

  it('tells the team when a client’s email bounces, but not about a mistyped sign-up', async () => {
    await tell('email.bounced', { email_id: await send(), to: ['ann@example.com'], bounce: { type: 'Permanent', message: 'No such mailbox' } }).expect(204);
    await tell('email.bounced', { email_id: await send('verify', 'typo@example.com'), to: ['typo@example.com'], bounce: { type: 'Permanent' } }).expect(204);
    expect(await bells()).toMatchObject([{ title: 'An email didn’t reach ann@example.com', body: 'No such mailbox', url: '/(app)/emails' }]);
  });

  it('stops the newsletter for addresses that don’t work or complained, until they sign up again', async () => {
    await Subscriber.create([{ email: 'gone@example.com' }, { email: 'full@example.com' }, { email: 'cross@example.com' }]);
    await tell('email.bounced', { to: ['Gone@example.com'], bounce: { type: 'Permanent' } }).expect(204);
    await tell('email.bounced', { to: ['full@example.com'], bounce: { type: 'Transient' } }).expect(204);
    await tell('email.complained', { to: ['cross@example.com'] }).expect(204);
    const by = Object.fromEntries((await Subscriber.find().lean()).map((s) => [s.email, [s.status, s.stoppedBy]]));
    expect(by).toEqual({ 'gone@example.com': ['unsubscribed', 'bounce'], 'full@example.com': ['subscribed', undefined], 'cross@example.com': ['unsubscribed', 'complaint'] });
    await request(app).post('/api/newsletter').send({ email: 'gone@example.com' }).expect(201);
    const back = await Subscriber.findOne({ email: 'gone@example.com' });
    expect([back!.status, back!.stoppedBy]).toEqual(['subscribed', undefined]);
  });

  it('counts an issue’s deliveries once each, however often Resend repeats itself', async () => {
    const i = await NewsletterIssue.create({ subject: 'S', headline: 'H', body: 'Body text long enough.', createdBy: 'u', status: 'sent' }), d = { email_id: 'n', to: ['a@b.co'], tags: { newsletter: i.id } };
    await tell('email.delivered', d, { id: 'same' }).expect(204);
    await tell('email.delivered', d, { id: 'same' }).expect(204);
    await tell('email.delivered', d).expect(204);
    await tell('email.bounced', { ...d, bounce: { type: 'Permanent' } }).expect(204);
    await tell('email.delivered', { ...d, tags: { newsletter: 'other' } }).expect(204);
    expect(await NewsletterIssue.findById(i.id)).toMatchObject({ delivered: 2, bounced: 1, complained: 0 });
  });
});

describe('who emails come from', () => {
  it('is support, except the thank-you, which is from Dashante and replies there', async () => {
    await send();
    await notify({ to: 'ann@example.com', template: 'thank-you', dedupeKey: 'ty', data: { client_name: 'Ann', project_name: 'Site', client_url: 'https://ann.example.com', live_url: 'https://ann.example.com', site_url: 'https://ann.example.com' } });
    expect(mails.map((m) => [m.from, m.replyTo])).toEqual([['Hectyk <support@hectyk.com>', 'support@hectyk.com'], ['Dashante at Hectyk <dashante@hectyk.com>', 'Dashante at Hectyk <dashante@hectyk.com>']]);
  });
  it('can be chosen for one email, replies included', async () => {
    const data = { project_name: 'Site', staging_url: 'https://s.example.com', client_name: 'Ann', live_url: 'https://ann.example.com' };
    await notify({ to: 'ann@example.com', template: 'final-review', dedupeKey: 'f1', sender: 'dashante', data }); await notify({ to: 'ann@example.com', template: 'thank-you', dedupeKey: 't2', sender: 'support', data });
    expect(mails.map((m) => [m.from, m.replyTo])).toEqual([['Dashante at Hectyk <dashante@hectyk.com>', 'Dashante at Hectyk <dashante@hectyk.com>'], ['Hectyk <support@hectyk.com>', 'support@hectyk.com']]);
  });
});

describe('sending one again', () => {
  const again = (id: unknown, who = staff) => request(app).post(`/api/staff/emails/${String(id)}/resend`).set(who);
  const rows = async () => (await request(app).get('/api/staff/emails').set(staff)).body.data.items;
  it('sends the same words, from and to the same addresses, once per tap, and lists it', async () => {
    await notify({ to: 'ann@example.com', template: 'thank-you', dedupeKey: 'ty9', data: { client_name: 'Ann', project_name: 'Site', live_url: 'https://ann.example.com' } });
    const [e] = await rows(); expect(e.canResend).toBe(true); expect(e.providerId).toBeUndefined();
    expect((await again(e._id)).status).toBe(201);
    expect(mails).toHaveLength(2); for (const k of ['from', 'to', 'replyTo', 'subject', 'html'] as const) expect((mails[1] as never)[k], k).toEqual((mails[0] as never)[k]);
    expect((await again(e._id)).body.error.code).toBe('already_sent');
    expect((await rows()).map((r: { status: string }) => r.status)).toEqual(['accepted', 'accepted']);
    kept.clear(); await EmailLog.updateMany({ dedupeKey: /^resend-/ }, { dedupeKey: 'old' });
    expect((await again(e._id)).body.error.code).toBe('too_old');
  });
  it('one that failed goes under its own key, and what was kept for it is removed', async () => {
    refuse = 'down'; const m = { to: 'ann@example.com', template: 'project-created', dedupeKey: 'pc1', data: { client_name: 'Ann', project_name: 'Site', project_url: 'https://hectyk.com/p' } };
    await notify(m); refuse = '';
    const [e] = await rows(); expect([e.status, e.canResend, e.retry]).toEqual(['failed', true, undefined]);
    expect((await again(e._id)).status).toBe(201);
    expect((await notify(m)).status).toBe('skipped'); expect(mails).toHaveLength(1);
    const after = await EmailLog.findOne({ dedupeKey: 'pc1' }).select('+retry').lean(); expect([after!.status, after!.retry, after!.error]).toEqual(['accepted', undefined, undefined]);
  });
  it('keeps nothing of a sign-in code that failed', async () => {
    refuse = 'down'; await notify({ to: 'ann@example.com', template: 'verify', dedupeKey: 'v1', data: { code: '482913' } });
    const e = await EmailLog.findOne({ dedupeKey: 'v1' }).select('+retry').lean(); expect(e!.status).toBe('failed'); expect(JSON.stringify(e)).not.toContain('482913');
  });
  it('never codes, spam complaints, opt-outs, or for clients', async () => {
    const id = await send(); await send('verify', 'bob@example.com'); await tell('email.complained', { email_id: id });
    for (const r of await rows()) { expect([r.template, r.canResend]).toEqual([r.template, false]); expect((await again(r._id)).status).toBe(409); }
    await EmailLog.deleteMany({}); mails.length = 0;
    await notify({ to: 'cy@example.com', template: 'project-created', dedupeKey: 'cy', recipientId: 'user_cy', data: { client_name: 'Cy', project_name: 'S', project_url: 'https://hectyk.com/p' } });
    const [e] = await rows(); expect((await again(e._id, { 'x-test-user': 'u', 'x-test-role': 'client' })).status).toBe(403); expect((await again('a'.repeat(24))).status).toBe(404);
    const { Preference } = await import('../models/Work.js'); await Preference.create({ clerkUserId: 'user_cy', emails: { updates: false } });
    expect((await again(e._id)).body.data.status).toBe('opted_out'); expect(mails).toHaveLength(1);
  });
});

describe('the emails screen', () => {
  it('is for staff, and lists, filters and pages', async () => {
    await request(app).get('/api/staff/emails').set({ 'x-test-user': 'u' }).expect(403);
    const id = await send();
    await send('project-created', 'bob@example.com');
    await tell('email.bounced', { email_id: id, bounce: { type: 'Permanent', message: 'No such mailbox' } });
    const all = (await request(app).get('/api/staff/emails').set(staff).expect(200)).body.data;
    expect(all).toMatchObject({ next: null, last30: { sent: 2, delivered: 0, problems: 1 }, setup: { sending: true, from: 'Hectyk <support@hectyk.com>', tracking: true } });
    expect(all.items[0]).toMatchObject({ to: 'bob@example.com', name: 'Project created' });
    const get = async (q: string) => (await request(app).get(`/api/staff/emails?${q}`).set(staff).expect(200)).body.data.items.map((i: { to: string }) => i.to);
    expect(await get('show=problems')).toEqual(['ann@example.com']);
    expect(await get('to=BOB')).toEqual(['bob@example.com']);
    expect(await get(`before=${all.items[0]._id}`)).toEqual(['ann@example.com']);
    await EmailLog.insertMany(Array.from({ length: 60 }, (_, i) => ({ template: 'status', to: `p${i}@example.com`, status: 'accepted' })));
    expect((await request(app).get('/api/staff/emails').set(staff)).body.data).toMatchObject({ next: expect.stringMatching(/^[a-f0-9]{24}$/) });
  });

  it('sends a test to the person asking, and says why when Resend refuses', async () => {
    const r = await request(app).post('/api/staff/emails/test').set(staff).expect(200);
    expect(r.body.data).toEqual({ sentTo: 'staff_1@example.com' });
    refuse = 'API key is invalid';
    const bad = await request(app).post('/api/staff/emails/test').set(staff).expect(502);
    expect(bad.body.error.message).toContain('API key is invalid');
    expect(await EmailLog.countDocuments({ template: 'test', status: 'failed' })).toBe(1);
  });
});
