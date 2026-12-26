import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { renderEmail } from '../email/templates.js';
import { EmailLog } from '../models/EmailLog.js';
import { Notification } from '../models/Desk.js';
import { Membership } from '../models/Team.js';
import { DeliveryItem } from '../models/Work.js';
import { optedOut } from '../services/notify.js';

vi.hoisted(() => { process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/hectyk-test'; });

// Principal from headers, standing in for a verified Clerk session (same stand-in as portal.test.ts).
vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  const principal = (req: any) => (req.header('x-test-user') ? { clerkUserId: req.header('x-test-user'), role: req.header('x-test-role') ?? 'client', ...(req.header('x-test-owner') ? { ownerId: req.header('x-test-owner'), orgRole: 'member' } : { orgRole: 'owner' }) } : null);
  return {
    clerkConfigured: true,
    authenticate: (_q: unknown, _s: unknown, next: () => void) => next(),
    optionalAuth: (req: any, _s: unknown, next: () => void) => { req.principal = principal(req) ?? undefined; next(); },
    requireAuth: (req: any, _s: unknown, next: (e?: unknown) => void) => { const p = principal(req); if (!p) return next(unauthorized()); req.principal = p; next(); },
    canSeeInvoices: (p: any) => p?.orgRole !== 'member' || !!p.canBill,
    ownerOrStaff: (req: any, _s: unknown, next: (e?: unknown) => void) => (req.principal?.orgRole === 'member' ? next(forbidden()) : next()),
    requireRole: (...roles: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) => (roles.includes(req.principal?.role) ? next() : next(forbidden())),
  };
});
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {},
  isOnboarded: async (id: string) => id === 'user_onboarded_elsewhere',
  getUserEmail: async (id: string) => `${id}@example.com`,
  describeUsers: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { id, name: `Name ${id}`, email: `${id}@example.com` }])),
  searchUsers: async () => [],
}));

// The real renderer runs (so missing or bad template data fails the test); only the Resend call is replaced.
vi.mock('../services/email.js', async () => {
  const { renderEmail } = await import('../email/templates.js');
  const defaults = { dashboard_url: 'https://app.test/portal', settings_url: 'https://app.test/portal/settings', support_url: 'https://app.test/portal/support', admin_url: 'https://app.test', team_email: 'team@app.test' };
  return {
    teamAddress: () => 'team@app.test',
    sendTemplate: async (o: { template: string; data: Record<string, string> }) => {
      try { renderEmail(o.template, o.data, { defaults, allowHttp: true }); return { status: 'accepted', providerId: `test-${o.template}` }; }
      catch (e) { return { status: 'failed', error: (e as Error).message }; }
    },
  };
});

let mongod: MongoMemoryServer;
let app: import('express').Express;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const as = (id: string) => ({ 'x-test-user': id });
const logs = async (template: string, to?: string) => {
  const rows = await EmailLog.find({ template, ...(to ? { to } : {}) }).lean();
  for (const r of rows) if (r.error !== 'opted out') expect(r.status, `${template}: ${r.error}`).toBe('accepted'); // rendered with real data
  return rows;
};

async function newProject(client: string, milestones = [{ title: 'Discovery', done: false }, { title: 'Design', done: false }]) {
  const r = await request(app).post('/api/projects').set(staff).send({ clerkUserId: client, name: `Site for ${client}`, milestones });
  expect(r.status).toBe(201);
  return r.body.data._id as string;
}

describe('email preferences', () => {
  it('skips optional emails a person switched off, but never receipts', async () => {
    await request(app).put('/api/preferences').set(as('user_quiet')).send({ emails: { updates: false } }).expect(200);
    expect(await optedOut('user_quiet', 'status')).toBe(true);
    expect(await optedOut('user_quiet', 'meeting-confirm')).toBe(false); // other categories stay on
    expect(await optedOut('user_quiet', 'paid')).toBe(false); // receipts are always sent
    expect(await optedOut('user_nobody', 'status')).toBe(false); // no saved choice = default on

    const id = await newProject('user_quiet');
    await request(app).patch(`/api/projects/${id}`).set(staff).send({ status: 'design' }).expect(200);
    const [log] = await logs('status', 'user_quiet@example.com');
    expect(log?.status).toBe('skipped');
    expect(log?.error).toBe('opted out');
    // The in-app notification still arrives: the choice is about email.
    expect(await Notification.exists({ clerkUserId: 'user_quiet', title: /design/i })).toBeTruthy();
  });
});

describe('project updates', () => {
  it('emails a status change', async () => {
    const id = await newProject('user_upd');
    await request(app).patch(`/api/projects/${id}`).set(staff).send({ status: 'build' }).expect(200);
    const [log] = await logs('status', 'user_upd@example.com');
    expect(log?.status, log?.error ?? undefined).toBe('accepted');
  });

  it.each(['requested', 'pitch'])('says a project has started, once, when it was %s', async (from) => {
    const who = `user_start_${from}`, to = `${who}@example.com`, name = `Villa site ${from.length}`;
    const made = from === 'pitch' ? await request(app).post('/api/projects').set(staff).send({ clerkUserId: who, name, status: 'pitch' })
      : await request(app).post('/api/projects/requests').set(as(who)).send({ name, type: 'Website', goal: 'Let guests book villas online without calling us.', needs: ['Design'] });
    expect(made.status).toBe(201);
    const move = (status: string) => request(app).patch(`/api/projects/${made.body.data._id}`).set(staff).send({ status }).expect(200);
    await move('onboarding');
    expect(await logs('project-created', to)).toHaveLength(1);
    expect(await logs('status', to)).toHaveLength(0);
    expect((await Notification.find({ clerkUserId: who }).lean()).map((n) => n.title)).toEqual([`${name} has started`]);
    await move('design'); await move(from === 'pitch' ? 'declined' : 'requested'); await move('onboarding'); await move('build'); await move('onboarding');
    expect(await logs('project-created', to)).toHaveLength(1);
    const read = JSON.stringify([await Notification.find({ clerkUserId: who }).select('title body').lean()]);
    expect(read).not.toMatch(/onboarding|requested/i);
  });

  it('never calls a stage onboarding, or a request a stage, in an email', async () => {
    const base = { dashboard_url: 'https://x.test', settings_url: 'https://x.test', support_url: 'https://x.test', team_email: 't@x.test', project_name: 'Acme', project_url: 'https://x.test/p' };
    const started = renderEmail('project-created', base);
    expect(started.subject).toBe('Acme has started');
    for (const e of [started, renderEmail('status', { ...base, current_status: 'Design and prototyping', phase_key: 'design' })]) {
      expect(e.html).toContain('Planning');
      expect(`${e.subject}${e.html}${e.text}`).not.toMatch(/onboarding|requested/i);
    }
  });

  it('respects someone who turned project emails off when their project starts', async () => {
    await request(app).put('/api/preferences').set(as('user_hush')).send({ emails: { updates: false } }).expect(200);
    const r = await request(app).post('/api/projects').set(staff).send({ clerkUserId: 'user_hush', name: 'Quiet', status: 'pitch' }).expect(201);
    await request(app).patch(`/api/projects/${r.body.data._id}`).set(staff).send({ status: 'onboarding' }).expect(200);
    expect((await logs('project-created', 'user_hush@example.com')).map((l) => l.status)).toEqual(['skipped']);
  });

  it('says nothing to the client about a pitch', async () => {
    const r = await request(app).post('/api/projects').set(staff).send({ clerkUserId: 'user_pitch', name: 'Pitch', status: 'pitch' }).expect(201);
    await request(app).patch(`/api/projects/${r.body.data._id}`).set(staff).send({ status: 'declined' }).expect(200);
    expect(await logs('status', 'user_pitch@example.com')).toHaveLength(0);
  });

  it('emails each newly completed milestone once', async () => {
    const id = await newProject('user_ms');
    const done = [{ title: 'Discovery', done: true }, { title: 'Design', done: false }];
    await request(app).patch(`/api/projects/${id}`).set(staff).send({ milestones: done }).expect(200);
    await request(app).patch(`/api/projects/${id}`).set(staff).send({ milestones: done }).expect(200); // saved again: no repeat
    const sent = await logs('milestone', 'user_ms@example.com');
    expect(sent).toHaveLength(1);
  });

  it('emails when a delivery item starts waiting on the client', async () => {
    const d = await DeliveryItem.create({ clerkUserId: 'user_dl', quoteId: new mongoose.Types.ObjectId(), addonId: 'page', name: 'Extra page', qty: 1, billing: 'one-time', status: 'scheduled' });
    await request(app).patch(`/api/delivery/${d.id}`).set(staff).send({ status: 'in_progress' }).expect(200);
    expect(await logs('action', 'user_dl@example.com')).toHaveLength(0);
    await request(app).patch(`/api/delivery/${d.id}`).set(staff).send({ status: 'awaiting_info', note: 'Send the page copy' }).expect(200);
    expect(await logs('action', 'user_dl@example.com')).toHaveLength(1);
  });

  it('emails the handover once, when it first gets a live address', async () => {
    const id = await newProject('user_ho');
    await request(app).put(`/api/handover/${id}`).set(staff).send({ checklist: [] }).expect(200);
    expect(await logs('handover', 'user_ho@example.com')).toHaveLength(0);
    await request(app).put(`/api/handover/${id}`).set(staff).send({ liveUrl: 'https://example.com' }).expect(200);
    await request(app).put(`/api/handover/${id}`).set(staff).send({ liveUrl: 'https://example.org' }).expect(200);
    expect(await logs('handover', 'user_ho@example.com')).toHaveLength(1);
  });
});

describe('team invitations', () => {
  it('emails the invited person, and the owner when they join', async () => {
    await request(app).post('/api/team/invites').set(as('user_owner')).send({ email: 'user_carol@example.com' }).expect(201);
    expect(await logs('invite', 'user_carol@example.com')).toHaveLength(1);

    const me = await request(app).get('/api/me').set(as('user_carol')).expect(200);
    expect(me.body.data.invitation.organization).toBeTruthy();
    expect(await logs('member', 'user_owner@example.com')).toHaveLength(0); // nothing happens until they choose
    await request(app).post(`/api/team/invites/${me.body.data.invitation.id}/accept`).set(as('user_carol')).expect(200);
    expect(await Membership.exists({ ownerId: 'user_owner', memberId: 'user_carol' })).toBeTruthy();
    expect(await logs('member', 'user_owner@example.com')).toHaveLength(1);
  });
});

describe('onboarding answers', () => {
  it('accepts what the form sends, including unknown keys, and refuses oversize known fields', async () => {
    await request(app).put('/api/onboarding').set(as('user_onb')).send({ step: 1, answers: { org: 'Acme', goals: 'Sell|Book', newField: 'x', _done: 'business,goals' } }).expect(200);
    await request(app).put('/api/onboarding').set(as('user_onb')).send({ step: 1, answers: { org: 'x'.repeat(501) } }).expect(422);
    await request(app).put('/api/onboarding').set(as('user_onb')).send({ step: 1, answers: { targetDate: 'next week' } }).expect(422);
    // A half-typed email autosaves fine...
    await request(app).put('/api/onboarding').set(as('user_onb')).send({ step: 2, answers: { service: 'Website', org: 'Acme', desc: 'Shop', contact: 'Al', email: 'al@' } }).expect(200);
    // ...but cannot be submitted.
    const r = await request(app).post('/api/onboarding/complete').set(as('user_onb')).send({}).expect(422);
    expect(r.body.error.message).toMatch(/valid contact email/);
  });
});

describe('templates no longer send sample copy', () => {
  const base = { dashboard_url: 'https://x.test', settings_url: 'https://x.test', support_url: 'https://x.test', team_email: 't@x.test' };
  it('milestone, action, status and handover use real data only', () => {
    const m = renderEmail('milestone', { ...base, project_name: 'Acme', event_date: '1 Jan', milestone_name: 'Wireframes', project_url: 'https://x.test/p' });
    expect(m.subject).toBe('Milestone complete: Wireframes');
    expect(m.text).not.toMatch(/Discovery|Sitemap/);
    const a = renderEmail('action', { ...base, project_name: 'Acme', project_url: 'https://x.test/p', item_name: 'Logo', action_label: 'Awaiting your info' });
    expect(a.text).not.toMatch(/Rooms and About|2 pages/);
    const s = renderEmail('status', { ...base, project_name: 'Acme', current_status: 'Development', project_url: 'https://x.test/p', phase_key: 'build' });
    expect(s.text).not.toMatch(/Design has started/);
    expect(s.text).toMatch(/\[x\] Design and prototyping/);
    const h = renderEmail('handover', { ...base, project_name: 'Acme', handover_url: 'https://x.test/h' });
    expect(h.text).not.toMatch(/Final design files| plan\n/);
  });
  it('escapes data placed into overridden blocks', () => {
    const m = renderEmail('milestone', { ...base, project_name: 'Acme', event_date: '1 Jan', milestone_name: '<script>x</script>', project_url: 'https://x.test/p' });
    expect(m.html).not.toContain('<script>x</script>');
  });
});

describe('Clerk account deleted', () => {
  it('removes team links and personal settings but keeps business records', async () => {
    const { forgetUser } = await import('../services/accounts.js');
    const { Invitation } = await import('../models/Team.js');
    const { Preference, Project } = await import('../models/Work.js');
    await Membership.create({ ownerId: 'user_gone', memberId: 'user_member', email: 'm@example.com' });
    await Membership.create({ ownerId: 'user_other', memberId: 'user_gone', email: 'g@example.com' });
    await Invitation.create({ ownerId: 'user_gone', email: 'x@example.com', invitedBy: 'user_gone' });
    await Preference.create({ clerkUserId: 'user_gone' });
    await Project.create({ clerkUserId: 'user_gone', name: 'Kept' });
    await forgetUser('user_gone');
    await forgetUser('user_gone'); // a retried webhook is harmless
    expect(await Membership.countDocuments({ $or: [{ ownerId: 'user_gone' }, { memberId: 'user_gone' }] })).toBe(0);
    expect(await Invitation.countDocuments({ ownerId: 'user_gone' })).toBe(0);
    expect(await Preference.countDocuments({ clerkUserId: 'user_gone' })).toBe(0);
    expect(await Project.countDocuments({ clerkUserId: 'user_gone' })).toBe(1);
  });
});
