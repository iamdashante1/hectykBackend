import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

// File storage switched on, with a fake download link (no network).
vi.mock('../services/cloudinary.js', () => ({
  cloudinaryConfigured: true,
  clientFolder: (id: string) => `clients/${id}`,
  cloudinary: { utils: { private_download_url: () => 'https://files.test/x', api_sign_request: () => 'sig' }, api: { resource: async () => null }, uploader: { destroy: async () => ({}) } },
}));

let mongod: MongoMemoryServer;
let app: import('express').Express;
let M: typeof import('../models/Team.js');
let W: typeof import('../models/Work.js');
let FileAsset: typeof import('../models/FileAsset.js')['FileAsset'];
let Handover: typeof import('../models/Handover.js')['Handover'];
let Notification: typeof import('../models/Desk.js')['Notification'];
let EmailLog: typeof import('../models/EmailLog.js')['EmailLog'];

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  M = await import('../models/Team.js');
  W = await import('../models/Work.js');
  ({ FileAsset } = await import('../models/FileAsset.js'));
  ({ Handover } = await import('../models/Handover.js'));
  ({ Notification } = await import('../models/Desk.js'));
  ({ EmailLog } = await import('../models/EmailLog.js'));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const as = (id: string) => ({ 'x-test-user': id });
const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const OWNER = 'user_owner';

async function team() {
  await M.Membership.create([
    { ownerId: OWNER, memberId: 'user_admin', email: 'user_admin@example.com', role: 'admin' },
    { ownerId: OWNER, memberId: 'user_plain', email: 'user_plain@example.com' },
    { ownerId: OWNER, memberId: 'user_other', email: 'user_other@example.com' },
    { ownerId: OWNER, memberId: 'user_books', email: 'user_books@example.com', canBill: true },
  ]);
}

describe('team admin role', () => {
  beforeAll(team);

  it('lets a team admin invite, resend, cancel and remove plain members', async () => {
    const inv = await request(app).post('/api/team/invites').set(as('user_admin')).send({ email: 'new@example.com' });
    expect(inv.status).toBe(201);
    const list = (await request(app).get('/api/team').set(as('user_admin'))).body.data;
    expect(list.canManage).toBe(true);
    expect(list.youAreAdmin).toBe(true);
    expect(list.invites.map((i: any) => i.email)).toContain('new@example.com');
    expect((await request(app).delete(`/api/team/invites/${inv.body.data._id}`).set(as('user_admin'))).status).toBe(204);
    expect((await request(app).delete('/api/team/members/user_other').set(as('user_admin'))).status).toBe(204);
    expect(await M.Membership.exists({ memberId: 'user_other' })).toBeNull();
  });

  it('stops a team admin from changing access, removing an admin or the owner, or transferring', async () => {
    expect((await request(app).patch('/api/team/members/user_plain').set(as('user_admin')).send({ invoices: true })).status).toBe(403);
    expect((await request(app).patch('/api/team/members/user_admin').set(as('user_admin')).send({ role: 'admin' })).status).toBe(403);
    expect((await request(app).post('/api/team/transfer').set(as('user_admin')).send({ memberId: 'user_plain' })).status).toBe(403);
    expect((await request(app).delete('/api/team/members/user_admin').set(as('user_admin'))).status).toBe(409); // themselves: use Leave
    await M.Membership.create({ ownerId: OWNER, memberId: 'user_admin2', email: 'a2@example.com', role: 'admin' });
    expect((await request(app).delete('/api/team/members/user_admin2').set(as('user_admin'))).status).toBe(403);
    expect((await request(app).delete(`/api/team/members/${OWNER}`).set(as('user_admin'))).status).toBe(404); // the owner has no member row
  });

  it('keeps plain members out of team management and doesn’t give admins invoices', async () => {
    expect((await request(app).post('/api/team/invites').set(as('user_plain')).send({ email: 'x@example.com' })).status).toBe(403);
    expect((await request(app).get('/api/team').set(as('user_plain'))).body.data.invites).toEqual([]);
    expect((await request(app).get('/api/invoices').set(as('user_admin'))).status).toBe(403);
  });

  it('lets the owner make and unmake admins', async () => {
    const r = await request(app).patch('/api/team/members/user_plain').set(as(OWNER)).send({ role: 'admin' });
    expect(r.status).toBe(200);
    expect(r.body.data.role).toBe('admin');
    expect((await request(app).post('/api/team/invites').set(as('user_plain')).send({ email: 'y@example.com' })).status).toBe(201);
    await request(app).patch('/api/team/members/user_plain').set(as(OWNER)).send({ role: 'member' });
    expect((await request(app).post('/api/team/invites').set(as('user_plain')).send({ email: 'z@example.com' })).status).toBe(403);
    expect((await request(app).patch('/api/team/members/user_plain').set(as(OWNER)).send({})).status).toBe(422);
  });
});

describe('per-project access', () => {
  const OWN = 'user_acct2';
  let open: string, hidden: string, theirs: string;
  beforeAll(async () => {
    await M.Membership.create({ ownerId: OWN, memberId: 'user_limited', email: 'user_limited@example.com' });
    const ps = await W.Project.create([{ clerkUserId: OWN, name: 'Open', status: 'design' }, { clerkUserId: OWN, name: 'Hidden', status: 'design' }, { clerkUserId: 'user_stranger', name: 'Theirs', status: 'design' }]);
    [open, hidden, theirs] = ps.map((p) => p.id);
    await FileAsset.create([
      { clerkUserId: OWN, uploadedBy: 'staff_1', projectId: open, name: 'open.pdf', publicId: 'p/open', resourceType: 'raw', bytes: 1 },
      { clerkUserId: OWN, uploadedBy: 'staff_1', projectId: hidden, name: 'hidden.pdf', publicId: 'p/hidden', resourceType: 'raw', bytes: 1 },
      { clerkUserId: OWN, uploadedBy: 'staff_1', name: 'contract.pdf', publicId: 'p/acct', resourceType: 'raw', bytes: 1 },
      { clerkUserId: OWN, uploadedBy: 'user_limited', name: 'mine.pdf', publicId: 'p/mine', resourceType: 'raw', bytes: 1 },
    ]);
    await Handover.create([{ projectId: open, clerkUserId: OWN }, { projectId: hidden, clerkUserId: OWN }]);
  });

  it('refuses projects from another account', async () => {
    expect((await request(app).patch('/api/team/members/user_limited').set(as(OWN)).send({ allProjects: false, projectIds: [open, theirs] })).status).toBe(422);
  });

  it('shows a limited member only their projects, their files and handovers', async () => {
    const r = await request(app).patch('/api/team/members/user_limited').set(as(OWN)).send({ allProjects: false, projectIds: [open] });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ allProjects: false, projectIds: [open] });
    const me = as('user_limited');
    expect((await request(app).get('/api/projects').set(me)).body.data.map((p: any) => p.name)).toEqual(['Open']);
    expect((await request(app).get(`/api/projects/${hidden}`).set(me)).status).toBe(404);
    expect((await request(app).get(`/api/projects/${open}`).set(me)).status).toBe(200);
    expect((await request(app).get('/api/files').set(me)).body.data.map((f: any) => f.name).sort()).toEqual(['mine.pdf', 'open.pdf']);
    const hiddenFile = await FileAsset.findOne({ name: 'hidden.pdf' });
    expect((await request(app).get(`/api/files/${hiddenFile!.id}/download`).set(me)).status).toBe(404);
    expect((await request(app).get('/api/handover').set(me)).body.data.map((h: any) => h.projectId)).toEqual([open]);
    // The owner still sees everything.
    expect((await request(app).get('/api/projects').set(as(OWN))).body.data).toHaveLength(2);
    expect((await request(app).get('/api/files').set(as(OWN))).body.data).toHaveLength(4);
  });

  it('adds a project the limited member asks for to their list', async () => {
    const r = await request(app).post('/api/projects/requests').set(as('user_limited')).send({ name: 'My idea', type: 'Website', goal: 'A new site for the shop, with booking.' });
    expect(r.status).toBe(201);
    expect((await request(app).get('/api/projects').set(as('user_limited'))).body.data.map((p: any) => p.name).sort()).toEqual(['My idea', 'Open']);
  });

  it('tells the right people about a project update', async () => {
    await M.Membership.create({ ownerId: OWN, memberId: 'user_all', email: 'user_all@example.com' });
    expect((await request(app).patch(`/api/projects/${hidden}`).set(staff).send({ status: 'build' })).status).toBe(200);
    const who = (await Notification.find({ title: /^Hidden: now/ }).lean()).map((n) => n.clerkUserId).sort();
    expect(who).toEqual(['user_acct2', 'user_all']); // not the member limited to "Open"
    const keys = (await EmailLog.find({ template: 'status', dedupeKey: new RegExp(`^status-${hidden}`) }).lean()).map((e) => e.dedupeKey ?? '');
    expect(keys.some((k) => k.endsWith(':user_all'))).toBe(true);
    expect(keys.some((k) => k.endsWith(':user_limited'))).toBe(false);
  });

  it('can be set back to every project', async () => {
    await request(app).patch('/api/team/members/user_limited').set(as(OWN)).send({ allProjects: true });
    expect((await request(app).get(`/api/projects/${hidden}`).set(as('user_limited'))).status).toBe(200);
  });
});

describe('invoice notices', () => {
  it('reach only people with invoice access, once each', async () => {
    const { emailTeam, pushToTeam } = await import('../services/teamNotify.js');
    const send = () => emailTeam({ ownerId: OWNER, template: 'paid', data: { invoice_number: 'INV-1' }, dedupeKey: 'paid-test', billing: true, alreadySent: [`${OWNER}@example.com`] });
    await send(); await send();
    const logs = await EmailLog.find({ dedupeKey: /^paid-test/ }).lean();
    expect(logs.map((l) => l.dedupeKey)).toEqual(['paid-test:user_books']);
    await pushToTeam(OWNER, { title: 'Invoice test' }, undefined, { billing: true });
    expect((await Notification.find({ title: 'Invoice test' }).lean()).map((n) => n.clerkUserId)).toEqual(['user_books']);
  });
});

describe('team activity', () => {
  it('records team changes and client actions, newest first', async () => {
    await request(app).post('/api/support').set(as('user_books')).send({ subject: 'Login trouble', message: 'I can’t sign in on my phone.' });
    const r = await request(app).get('/api/team/activity').set(as(OWNER));
    expect(r.status).toBe(200);
    const kinds = r.body.data.map((e: any) => e.kind);
    expect(kinds[0]).toBe('support');
    expect(kinds).toEqual(expect.arrayContaining(['invite', 'invite_cancel', 'remove', 'access']));
    expect(r.body.data[0].actorLabel).toBe('user_books');
  });

  it('hides events on projects a limited member can’t see', async () => {
    const OWN = 'user_acct2';
    const hidden = (await W.Project.findOne({ name: 'Hidden' }))!.id;
    await M.TeamEvent.create({ ownerId: OWN, kind: 'file', summary: 'Uploaded secret.pdf', projectId: hidden });
    await request(app).patch('/api/team/members/user_limited').set(as(OWN)).send({ allProjects: false, projectIds: [] });
    const mine = (await request(app).get('/api/team/activity').set(as('user_limited'))).body.data.map((e: any) => e.summary);
    expect(mine).not.toContain('Uploaded secret.pdf');
    const owner = (await request(app).get('/api/team/activity').set(as(OWN))).body.data.map((e: any) => e.summary);
    expect(owner).toContain('Uploaded secret.pdf');
  });

  it('is visible to staff, by owner or member id, and pages', async () => {
    const byMember = await request(app).get('/api/staff/clients/user_books/activity').set(staff);
    expect(byMember.status).toBe(200);
    expect(byMember.body.data.length).toBeGreaterThan(0);
    expect(byMember.body.data.every((e: any) => e.ownerId === OWNER)).toBe(true);
    await M.TeamEvent.insertMany(Array.from({ length: 60 }, (_, i) => ({ ownerId: 'user_pager', kind: 'support', summary: `n${i}`, createdAt: new Date(Date.now() - i * 1000) })));
    const first = (await request(app).get('/api/staff/clients/user_pager/activity').set(staff)).body;
    expect(first.data).toHaveLength(50);
    const second = (await request(app).get(`/api/staff/clients/user_pager/activity?cursor=${encodeURIComponent(first.meta.next)}`).set(staff)).body;
    expect(second.data).toHaveLength(10);
    expect(second.meta.next).toBeNull();
    expect((await request(app).get('/api/staff/clients/user_pager/activity').set(as(OWNER))).status).toBe(403);
  });
});
