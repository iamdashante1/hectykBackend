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
  getUserEmail: async (id: string) => (id === 'user_nomail' ? null : `${id}@example.com`),
  describeUsers: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { id, name: id === 'user_noname' ? '' : 'Alex Morgan', email: `${id}@example.com` }])),
}));
// Real renderer, fake Resend: `sent` holds what would have gone out.
interface Sent { to: string; template?: string; subject: string; html: string; text: string }
const sent: Sent[] = [];
let resendDown = false;
vi.mock('../services/email.js', async () => {
  const { renderEmail } = await import('../email/templates.js');
  const defaults = { dashboard_url: 'https://app.test/portal', settings_url: 'https://app.test/s', support_url: 'https://app.test/h', admin_url: 'https://app.test', team_email: 'team@app.test', photo_url: 'https://api.test/email/crew-hug.jpg' };
  const go = (m: Sent) => { if (resendDown) return { status: 'failed', error: 'down' }; sent.push(m); return { status: 'accepted', providerId: 'test' }; };
  return {
    teamAddress: () => 'team@app.test',
    deliver: async (m: Sent) => go(m),
    sendTemplate: async (o: { to: string; template: string; data: Record<string, string> }) => {
      try { return go({ to: o.to, template: o.template, ...renderEmail(o.template, o.data, { defaults, allowHttp: true }) }); }
      catch (e) { return { status: 'failed', error: (e as Error).message }; }
    },
  };
});
let event: unknown;
vi.mock('@clerk/express/webhooks', () => ({ verifyWebhook: async () => event }));

let mongod: MongoMemoryServer, app: import('express').Express;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  Object.assign(process.env, { MONGODB_URI: mongod.getUri(), CLERK_WEBHOOK_SIGNING_SECRET: 'whsec_test', FEEDBACK_URL: 'https://forms.example.com/f' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(() => { sent.length = 0; resendDown = false; });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'team' }, client = { 'x-test-user': 'user_a' };
const project = async (owner = 'user_a') => {
  const id = (await request(app).post('/api/projects').set(staff).send({ clerkUserId: owner, name: 'Coastline', milestones: [{ title: 'Wireframes', done: false }] }).expect(201)).body.data._id as string;
  sent.length = 0;
  return id;
};
const mail = (id: string, body: object) => request(app).post(`/api/projects/${id}/emails`).set(staff).send(body);

describe('emails staff send about a project', () => {
  const cases: [string, object, RegExp[]][] = [
    ['kickoff', { startDate: '2027-01-11', needs: ['Your logo <b>files</b>', 'Domain access'] }, [/January 11, 2027/, /&lt;b&gt;files/, /Domain access/, /Wireframes/]],
    ['design-review', { deliverable: 'Homepage', previewUrl: 'https://preview.example.com/a', reviewBy: '2027-01-20' }, [/Homepage is ready/, /preview\.example\.com\/a/, /January 20, 2027/]],
    ['design-approved', { deliverable: 'Homepage', approvedBy: 'Alex Morgan' }, [/Alex Morgan/]],
    ['revision', { deliverable: 'Homepage', summary: 'Bigger button' }, [/Bigger button/, /REV-/]],
    ['timeline', { previousDate: '2027-02-01', updatedDate: '2027-02-08', reason: 'Waiting on photos' }, [/Launch moves to February 8, 2027/, /Waiting on photos/]],
    ['final-review', { stagingUrl: 'https://staging.example.com' }, [/staging\.example\.com/]],
    ['maintenance', { startsAt: '2027-02-01T03:00:00Z', endsAt: '2027-02-01T04:00:00Z' }, [/January 31, 2027/, /10:00/, /11:00/, /America\/Jamaica/]],
  ];
  it.each(cases)('%s says what staff typed, once, with no sample text', async (template, body, says) => {
    const id = await project();
    expect((await mail(id, { template, ...body })).body.data).toEqual({ status: 'accepted' });
    expect(sent.map((s) => [s.to, s.template])).toEqual([['user_a@example.com', template]]);
    for (const re of says) expect(sent[0]!.html).toMatch(re);
    expect(sent[0]!.html + sent[0]!.text + sent[0]!.subject).not.toMatch(/\{\{|undefined|Coastline to send|booking integration/);
    const again = await mail(id, { template, ...body });
    expect([again.status, again.body.error.code, sent.length]).toEqual([409, 'already_sent', 1]);
    const list = await request(app).get(`/api/projects/${id}/emails`).set(staff);
    expect(list.body.data.map((x: { template: string }) => x.template)).toEqual([template]);
  });

  it('refuses clients, strangers and bad input', async () => {
    const id = await project();
    expect((await request(app).post(`/api/projects/${id}/emails`).set(client).send({ template: 'thank-you' })).status).toBe(403);
    expect((await request(app).get(`/api/projects/${id}/emails`).set(client)).status).toBe(403);
    expect((await request(app).post(`/api/projects/${id}/emails`).send({ template: 'thank-you' })).status).toBe(401);
    for (const b of [{ template: 'invoice' }, { template: 'final-review', stagingUrl: 'http://x.com' }, { template: 'timeline', previousDate: '2027-01-01', updatedDate: '2027-01-01' }, { template: 'maintenance', startsAt: '2027-01-02', endsAt: '2027-01-01' }, { template: 'thank-you', live_url: 'https://evil.example' }])
      expect((await mail(id, b)).status, JSON.stringify(b)).toBe(422);
    expect((await mail('a'.repeat(24), { template: 'thank-you' })).status).toBe(404);
    expect(sent).toEqual([]);
  });

  it('thanks a client once, with their name, address and the photo', async () => {
    const id = await project();
    expect((await mail(id, { template: 'thank-you' })).body.error.code).toBe('no_live_url');
    await request(app).put(`/api/handover/${id}`).set(staff).send({ liveUrl: 'https://coastline.example' }).expect(200);
    sent.length = 0;
    expect((await mail(id, { template: 'thank-you' })).status).toBe(201);
    expect(sent[0]!.subject).toBe('Thank you, Alex');
    for (const s of ['https://coastline.example', 'https://api.test/email/crew-hug.jpg', 'Dashante, Hectyk']) expect(sent[0]!.html).toContain(s);
    expect((await mail(id, { template: 'thank-you' })).status).toBe(409);
    expect((await mail(await project('user_nomail'), { template: 'thank-you' })).body.error.code).toBe('no_client_email');
  });

  it('says so when it could not be sent, and can then be tried again', async () => {
    const id = await project(), body = { template: 'final-review', stagingUrl: 'https://staging.example.com' };
    resendDown = true;
    expect((await mail(id, body)).status).toBe(502);
    resendDown = false;
    expect((await mail(id, body)).status).toBe(201);
  });

  it('respects a client who turned these emails off, and tells staff', async () => {
    await request(app).put('/api/preferences').set({ 'x-test-user': 'user_quiet' }).send({ emails: { updates: false } }).expect(200);
    expect((await mail(await project('user_quiet'), { template: 'final-review', stagingUrl: 'https://s.example.com' })).body.data).toEqual({ status: 'opted_out' });
    expect(sent).toEqual([]);
  });
});

describe('meetings', () => {
  const day = 864e5, at = (n: number) => new Date(Math.floor((Date.now() + n * day) / 6e4) * 6e4).toISOString();
  it('a confirmed meeting that gets a new time is announced as moved, every time it moves', async () => {
    const m = (await request(app).post('/api/meetings').set(client).send({ title: 'Design call' })).body.data;
    const confirm = (startsAt: string) => request(app).post(`/api/meetings/${m._id}/confirm`).set(staff).send({ startsAt, durationMinutes: 30, timezone: 'America/Jamaica' }).expect(200);
    const [a, b] = [at(3), at(4)];
    await confirm(a); await confirm(a); await confirm(b); await confirm(a); await confirm(b);
    expect(sent.map((s) => s.template)).toEqual(['meeting-confirm', 'meeting-moved', 'meeting-moved', 'meeting-moved']);
    expect(sent[1]!.text).toMatch(/Was: .+\nNow: .+/);
    expect(sent[1]!.text).toContain('Video call');
  });
  it('sends notes once, only after the meeting', async () => {
    const { Meeting } = await import('../models/Desk.js');
    const m = await Meeting.create({ clerkUserId: 'user_a', email: 'user_a@example.com', title: 'Design call', status: 'confirmed', startsAt: new Date(Date.now() + day) });
    const notes = () => request(app).post(`/api/meetings/${m.id}/follow-up`).set(staff).send({ points: ['We send version 2', 'You send photos'] });
    expect((await notes()).status).toBe(409);
    await Meeting.updateOne({ _id: m._id }, { startsAt: new Date(Date.now() - day) });
    expect((await notes()).status).toBe(201);
    expect(sent[0]!.text).toMatch(/- We send version 2\n- You send photos/);
    expect((await notes()).status).toBe(409);
    expect((await request(app).post(`/api/meetings/${m.id}/follow-up`).set(client).send({ points: ['x'] })).status).toBe(403);
  });
});

describe('proposals, plans and feedback', () => {
  it('confirms an accepted proposal once', async () => {
    const q = (await request(app).post('/api/quotes/staff').set(staff).send({ title: 'Coastline website', clientId: 'user_a', contact: { name: 'Alex', email: 'alex@example.com' }, tierId: 'starter', items: [], customLines: [] })).body.data;
    for (const status of ['proposed', 'accepted']) await request(app).patch(`/api/quotes/${q._id}/status`).set(staff).send({ status }).expect(200);
    expect(sent.filter((s) => s.template === 'proposal-accepted').map((s) => [s.to, s.subject])).toEqual([['alex@example.com', 'Accepted: Coastline website']]);
    expect(sent[0]!.html).not.toMatch(/5%/);
  });
  it('sends a renewal notice when staff ask, once a month, for active plans only', async () => {
    const make = (status: string) => request(app).post('/api/staff/retainers').set(staff).send({ clientId: 'user_a', clientName: 'Alex', clientEmail: 'alex@example.com', title: 'Care plan', lines: [{ description: 'Care', quantity: 1, unitAmount: 1500000 }], dayOfMonth: 5, status });
    const on = (await make('active')).body.data, off = (await make('paused')).body.data;
    const notice = (id: string) => request(app).post(`/api/staff/retainers/${id}/renewal-notice`).set(staff);
    expect((await notice(on._id)).status).toBe(201);
    expect(sent[0]!.text).toMatch(/15,000/);
    expect((await notice(on._id)).status).toBe(409);
    expect((await notice(off._id)).status).toBe(409);
  });
  it('asks for feedback once, two weeks after launch, and never about old launches', async () => {
    const { feedbackRequests } = await import('../jobs/feedbackRequests.js');
    const { Handover } = await import('../models/Handover.js'), { Project } = await import('../models/Work.js');
    await Handover.deleteMany({});
    for (const [name, days] of [['new', 3], ['due', 15], ['old', 200]] as const) {
      const p = await Project.create({ clerkUserId: `user_${name}`, name, status: 'launched' });
      await Handover.create({ clerkUserId: p.clerkUserId, projectId: p.id, liveUrl: 'https://x.example', launchedAt: new Date(Date.now() - days * 864e5) });
    }
    await feedbackRequests.run(new Date()); await feedbackRequests.run(new Date());
    expect(sent.map((s) => [s.to, s.template])).toEqual([['user_due@example.com', 'feedback']]);
  });
});

describe('sign-in emails from Clerk', () => {
  let n = 0;
  const hook = (data: object) => { event = { type: 'email.created', data: { id: `ema_${++n}`, to_email_address: 'alex@example.com', delivered_by_clerk: false, subject: 'Clerk subject', body: '<p>Clerk body</p>', body_plain: 'Clerk body', ...data } }; return request(app).post('/api/webhooks/clerk').send('{}'); };
  it('stays quiet while Clerk delivers them itself', async () => {
    expect((await hook({ slug: 'verification_code', delivered_by_clerk: true, data: { otp_code: '123456' } })).status).toBe(204);
    expect(sent).toEqual([]);
  });
  it('uses our design for codes and security notices, and keeps codes out of the log', async () => {
    await hook({ slug: 'verification_code', data: { otp_code: '482913' } }).expect(204);
    await hook({ slug: 'reset_password_code', data: { otp_code: '111222' } }).expect(204);
    await hook({ slug: 'password_changed', data: {} }).expect(204);
    await hook({ slug: 'new_device_sign_in', data: {} }).expect(204);
    expect(sent.map((s) => s.template)).toEqual(['verify', 'reset', 'pw-changed', 'signin']);
    expect(sent[0]!.subject).toBe('482913 is your Hectyk code');
    const { EmailLog } = await import('../models/EmailLog.js');
    expect(JSON.stringify(await EmailLog.find({ dedupeKey: /^clerk-email/ }).lean())).not.toMatch(/482913|111222/);
  });
  it('passes on Clerk’s own words when it has no design, or a code is missing', async () => {
    await hook({ slug: 'magic_link_sign_in' }).expect(204);
    await hook({ slug: 'verification_code', data: null }).expect(204);
    expect(sent.map((s) => [s.template, s.subject])).toEqual([[undefined, 'Clerk subject'], [undefined, 'Clerk subject']]);
  });
  it('sends one email per event, and fails loudly so Clerk tries again', async () => {
    resendDown = true;
    expect((await hook({ id: 'ema_same', slug: 'verification_code', data: { otp_code: '482913' } })).status).toBe(502);
    resendDown = false;
    await request(app).post('/api/webhooks/clerk').send('{}').expect(204);
    await request(app).post('/api/webhooks/clerk').send('{}').expect(204);
    expect(sent.length).toBe(1);
  });
});

it('serves the photo to any mail app', async () => {
  const r = await request(app).get('/email/crew-hug.jpg').expect(200);
  expect([r.headers['content-type'], r.headers['cross-origin-resource-policy']]).toEqual(['image/jpeg', 'cross-origin']);
});
