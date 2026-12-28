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
  getUserEmail: async (id: string) => `${id}@example.com`, describeUsers: async () => ({}),
}));
let event: unknown;
vi.mock('@clerk/express/webhooks', () => ({ verifyWebhook: async () => event }));

let mongod: MongoMemoryServer, app: import('express').Express, flags: typeof import('../services/flags.js');
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  Object.assign(process.env, { MONGODB_URI: mongod.getUri(), CLERK_WEBHOOK_SIGNING_SECRET: 'whsec_test', CLOUDINARY_CLOUD_NAME: 'x', CLOUDINARY_API_KEY: 'x', CLOUDINARY_API_SECRET: 'x', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  flags = await import('../services/flags.js');
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(async () => { await mongoose.connection.collection('flags').deleteMany({}); flags.forgetFlags(); });

const admin = { 'x-test-user': 'boss', 'x-test-role': 'admin' }, team = { 'x-test-user': 'staff_1', 'x-test-role': 'team' }, client = { 'x-test-user': 'user_a' };
const set = (key: string, body: object, as: object = admin) => request(app).patch(`/api/staff/flags/${key}`).set(as as Record<string, string>).send(body);

describe('server flags', () => {
  it('starts with everything on, except referrals', async () => {
    const all = (await request(app).get('/api/staff/flags').set(team).expect(200)).body.data as { on: boolean; key: string }[];
    expect(all).toHaveLength(flags.FLAG_KEYS.length);
    expect(all.filter((f) => !f.on).map((f) => f.key)).toEqual(['referrals']);
  });
  it('only admins switch them, team can look, clients and strangers can’t', async () => {
    await set('support', { on: false }, team).expect(403);
    await set('support', { on: false }, client).expect(403);
    await request(app).patch('/api/staff/flags/support').send({ on: false }).expect(401);
    await request(app).get('/api/staff/flags').set(client).expect(403);
    expect(await flags.flagOn('support')).toBe(true);
  });
  it('refuses unknown flags and bad bodies', async () => {
    await set('constructor', { on: false }).expect(404);
    await set('nope', { on: false }).expect(404);
    await set('support', { on: 'no' }).expect(422);
    expect((await set('support', { on: false, message: 'x'.repeat(201) })).status).toBe(422);
  });
  it('tells the public what is on, and the words for what is off, without who changed it or the automatic ones', async () => {
    await set('meetings', { on: false, message: 'Back in May.' }).expect(200);
    const r = await request(app).get('/api/flags').expect(200);
    expect(r.body.data).toMatchObject({ meetings: false, support: true });
    expect(r.body.data).not.toHaveProperty('invoice-reminders');
    expect(r.body.meta.messages).toEqual({ meetings: 'Back in May.', referrals: 'Referrals are closed right now.' });
    expect(r.text).not.toMatch(/boss/);
  });
  it('keeps a custom message, and forgets it when it is emptied', async () => {
    const off = async () => (await request(app).post('/api/support').set(client).send({})).body.error;
    await set('support', { on: false, message: 'Back on Monday.' }).expect(200);
    expect(await off()).toMatchObject({ code: 'feature_off', message: 'Back on Monday.' });
    await set('support', { on: false }).expect(200);
    expect((await off()).message).toBe('Back on Monday.');
    await set('support', { on: false, message: '' }).expect(200);
    expect((await off()).message).toBe(flags.FLAGS.support.off);
  });
  it('writes each change to the audit log', async () => {
    await set('uploads', { on: false }).expect(200);
    const e = await mongoose.connection.collection('auditevents').findOne({ action: 'flag.update', entityId: 'uploads' });
    expect(e).toMatchObject({ actorId: 'boss', summary: 'File uploads switched off' });
  });
  // An empty body is refused by validation when the flag is on, so nothing here needs a full request.
  it.each([
    ['enquiries', '/api/inquiries'], ['newsletter-signup', '/api/newsletter'], ['quotes', '/api/quotes'], ['project-requests', '/api/projects/requests'],
    ['meetings', '/api/meetings'], ['support', '/api/support'], ['uploads', '/api/files/sign'], ['team-invites', '/api/team/invites'],
  ])('%s off closes %s at once, but not to signed-in staff', async (key, path) => {
    const code = async (as: Record<string, string>) => (await request(app).post(path).set(as).send({})).body.error?.code;
    expect(await code(client)).not.toBe('feature_off');
    await set(key, { on: false }).expect(200);
    expect(await code(client)).toBe('feature_off');
    const open = ['/api/inquiries', '/api/newsletter', '/api/quotes'].includes(path); // these don't know who is asking here
    expect((await code(team)) === 'feature_off').toBe(open);
    await set(key, { on: true }).expect(200);
    expect(await code(client)).not.toBe('feature_off');
  });
  it('keeps what it last knew when the database can’t be read', async () => {
    await set('support', { on: false }).expect(200);
    const { Flag } = await import('../models/Flag.js');
    const spy = vi.spyOn(Flag, 'find').mockImplementation(() => { throw new Error('down'); });
    flags.forgetFlags();
    expect(await flags.flagOn('support')).toBe(false);
    spy.mockRestore();
  });
  it('rests a job while its flag is off', async () => {
    const { runOnce } = await import('../jobs/runner.js');
    const job = { name: 'flag-test', everyMs: 0, flag: 'invoice-reminders' as const, run: async () => 'ran' };
    await set('invoice-reminders', { on: false }).expect(200);
    expect(await runOnce(job, 'me')).toBeNull();
    await set('invoice-reminders', { on: true }).expect(200);
    expect(await runOnce(job, 'me')).toBe('ran');
  });
  it('stops subscribing new accounts while that is off', async () => {
    const join = async (id: string) => {
      event = { type: 'user.created', data: { id, primary_email_address_id: 'e', email_addresses: [{ id: 'e', email_address: `${id}@example.com`, verification: { status: 'verified' } }], public_metadata: {} } };
      await request(app).post('/api/webhooks/clerk').set('content-type', 'application/json').send('{}').expect((r) => expect(r.status).toBeLessThan(300));
      return mongoose.connection.collection('subscribers').countDocuments({ clerkUserId: id });
    };
    await set('newsletter-new-accounts', { on: false }).expect(200);
    expect(await join('user_off')).toBe(0);
    await set('newsletter-new-accounts', { on: true }).expect(200);
    expect(await join('user_on')).toBe(1);
  });
});
