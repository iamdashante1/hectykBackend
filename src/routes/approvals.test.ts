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
const PREVIEW = 'https://preview.example.com/home';
const project = async (owner = 'alice', over: object = {}) => {
  const id = (await request(app).post('/api/projects').set(staff).send({ clerkUserId: owner, name: 'Coastline' }).expect(201)).body.data._id as string;
  if (Object.keys(over).length) await request(app).patch(`/api/projects/${id}`).set(staff).send(over).expect(200);
  sent.length = 0;
  return id;
};
const ask = (id: string, over: object = {}) => request(app).post(`/api/projects/${id}/emails`).set(staff).send({ template: 'design-review', deliverable: 'Homepage', previewUrl: PREVIEW, ...over });
const list = async (who: object, id: string) => (await request(app).get(`/api/approvals?projectId=${id}`).set(who as Record<string, string>).expect(200)).body.data;
const answer = (who: Record<string, string>, id: string, body: object) => request(app).post(`/api/approvals/${id}/answer`).set(who).send(body);

describe('approvals in the portal', () => {
  it('asks by email, takes one answer, tells staff and sends a copy', async () => {
    const p = await project();
    await ask(p, { reviewBy: '2027-01-20' }).expect(201);
    expect(sent[0]!.html).toContain(`/portal/projects/${p}`);
    expect(sent[0]!.html).toContain(PREVIEW);
    const [a] = await list(alice, p);
    expect(a).toMatchObject({ title: 'Homepage', status: 'pending', previewUrl: PREVIEW, canAnswer: true });
    expect(a.sentTo).toBeUndefined();
    expect(JSON.stringify(a)).not.toContain('token');
    sent.length = 0;
    const both = await Promise.all([answer(alice, a._id, { decision: 'approved' }), answer(alice, a._id, { decision: 'changes', note: 'Bigger' })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(sent).toHaveLength(1);
    expect((await list(alice, p))[0]).toMatchObject({ answer: { name: 'Name of alice' }, canAnswer: false });
    const { Notification } = await import('../models/Desk.js');
    expect(await Notification.countDocuments({ clerkUserId: 'staff', url: `/(app)/project/${p}` })).toBe(1);
  });

  it('needs a note to ask for changes, and a new round can use the same words', async () => {
    const p = await project();
    await ask(p).expect(201);
    expect((await ask(p)).body.error.code).toBe('already_sent');
    const [a] = await list(alice, p);
    expect((await answer(alice, a._id, { decision: 'changes' })).status).toBe(422);
    expect((await answer(alice, a._id, { decision: 'changes', note: '  ' })).status).toBe(422);
    sent.length = 0;
    await answer(alice, a._id, { decision: 'changes', note: 'A <b>bigger</b> button' }).expect(200);
    expect(sent.map((s) => s.template)).toEqual(['revision']);
    expect(sent[0]!.html).toContain('&lt;b&gt;bigger');
    await ask(p).expect(201);
    expect((await list(alice, p)).map((x: { status: string }) => x.status)).toEqual(['pending', 'changes']);
  });

  it('keeps other clients out, and lets only the owner and team Admins answer', async () => {
    const p = await project();
    await ask(p).expect(201);
    const [a] = await list(alice, p);
    expect(await list(bob, p)).toEqual([]);
    expect((await answer(bob, a._id, { decision: 'approved' })).status).toBe(404);
    expect((await request(app).get('/api/approvals')).status).toBe(401);
    expect((await list(amy, p))[0].canAnswer).toBe(false);
    expect((await answer(amy, a._id, { decision: 'approved' })).status).toBe(403);
    const limited = { ...boss, 'x-test-projects': 'f'.repeat(24) };
    expect(await list(limited, p)).toEqual([]);
    expect((await answer(limited, a._id, { decision: 'approved' })).status).toBe(404);
    expect((await answer(staff, a._id, { decision: 'approved' })).status).toBe(404);
    expect((await request(app).post(`/api/approvals/${a._id}/withdraw`).set(alice)).status).toBe(403);
    expect((await answer(boss, a._id, { decision: 'approved' })).status).toBe(200);
  });

  it('replaces an unanswered review of the same thing, and staff can withdraw one', async () => {
    const p = await project();
    await ask(p).expect(201);
    const [old] = await list(alice, p);
    await ask(p, { previewUrl: 'https://preview.example.com/v2' }).expect(201);
    const now = await list(alice, p);
    expect(now).toHaveLength(1);
    expect((await answer(alice, old._id, { decision: 'approved' })).status).toBe(409);
    await request(app).post(`/api/approvals/${now[0]._id}/withdraw`).set(staff).expect(200);
    expect(await list(alice, p)).toEqual([]);
    expect((await answer(alice, now[0]._id, { decision: 'approved' })).status).toBe(409);
    expect((await list(staff, p))[0].status).toBe('withdrawn');
  });

  it('final approval changes nothing else, and an address that isn’t theirs gets no way to answer', async () => {
    const p = await project('alice', { status: 'review' });
    const mail = { template: 'final-review', stagingUrl: 'https://staging.example.com' };
    await request(app).post('/api/staff/emails/send').set(staff).send({ to: 'friend@example.com', projectId: p, mail }).expect(201);
    expect(sent[0]!.html).not.toContain('Review and answer');
    expect(await list(staff, p)).toEqual([]);
    await request(app).post(`/api/projects/${p}/emails`).set(staff).send(mail).expect(201);
    const [a] = await list(alice, p);
    expect(a.title).toBe('The finished website');
    await answer(alice, a._id, { decision: 'approved' }).expect(200);
    expect((await request(app).get(`/api/projects/${p}`).set(alice)).body.data.status).toBe('review');
  });

  it('can be sent again after the email failed', async () => {
    const p = await project();
    resendDown = true;
    expect((await ask(p)).status).toBe(502);
    resendDown = false;
    await ask(p).expect(201);
    expect(await list(alice, p)).toHaveLength(1);
  });
});

describe('approvals without an account', () => {
  const local = async () => {
    const { Client } = await import('../models/Admin.js');
    const c = await Client.create({ createdBy: 'staff_1', name: 'Mo Bailey', email: `mo${Math.random().toString(36).slice(2)}@example.com` });
    const p = await project(`local_${c.id}`);
    await ask(p).expect(201);
    const url = /https:\/\/api\.example\.com(\/api\/review\/[\w-]+)/.exec(sent[0]!.html)![1]!;
    sent.length = 0;
    return { p, url };
  };
  const post = (url: string, body: object) => request(app).post(url).type('form').send(body);

  it('answers on a private page, once', async () => {
    const { p, url } = await local();
    const page = await request(app).get(url).expect(200);
    for (const s of ['Homepage', PREVIEW, `${url}/approve`, `${url}/changes`, '<textarea']) expect(page.text).toContain(s);
    expect((await list(staff, p))[0].status).toBe('pending'); // looking (or a mail scanner) answers nothing
    expect((await post(`${url}/changes`, { typedName: 'Mo Bailey' })).status).toBe(422);
    expect((await post(`${url}/changes`, { typedName: 'Mo Bailey', note: '<script>x</script> é'.padEnd(2000, 'é') })).status).toBe(200);
    expect(sent.map((s) => s.template)).toEqual(['revision']);
    expect(sent[0]!.html).toContain(url);
    expect((await post(`${url}/approve`, { typedName: 'Mo Bailey' })).text).toContain('Already answered');
    const after = await request(app).get(url).expect(200);
    expect(after.text).toContain('&lt;script&gt;');
    expect(after.text).not.toContain('<form');
    expect((await list(staff, p))[0]).toMatchObject({ status: 'changes', answer: { name: 'Mo Bailey' } });
  });

  it('refuses wrong, expired and replaced links', async () => {
    const { p, url } = await local();
    for (const bad of ['/api/review/x', `/api/review/${'a'.repeat(43)}`]) {
      expect((await request(app).get(bad)).status).toBe(404);
      expect((await post(`${bad}/approve`, { typedName: 'Mo Bailey' })).status).toBe(404);
    }
    const { Approval } = await import('../models/Approval.js');
    await Approval.updateMany({ projectId: p }, { $set: { tokenExpiresAt: new Date(Date.now() - 1000) } });
    expect((await request(app).get(url)).status).toBe(404);
    expect((await post(`${url}/approve`, { typedName: 'Mo Bailey' })).status).toBe(404);
    await Approval.updateMany({ projectId: p }, { $set: { tokenExpiresAt: new Date(Date.now() + 1e6) } });
    await ask(p, { previewUrl: 'https://preview.example.com/v2' }).expect(201);
    expect((await request(app).get(url)).status).toBe(404);
  });
});
