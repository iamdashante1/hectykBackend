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
  hasVerifiedEmail: async () => true, setOnboarded: async () => {}, isOnboarded: async () => false, searchUsers: async () => [], inviteUser: async () => 'sent',
  getUserEmail: async (id: string) => `${id}@example.com`,
  describeUsers: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { id, name: `Name of ${id}`, email: `${id}@example.com` }])),
}));
// Fake storage: `stored` holds the files; `broken` makes deleting one fail; `onDestroy` runs in the middle of a deletion.
const stored = new Set<string>(), broken = new Set<string>();
let onDestroy: (() => Promise<unknown>) | null = null;
vi.mock('../services/cloudinary.js', () => ({
  cloudinaryConfigured: true, clientFolder: (id: string) => `hectyk/clients/${id}`,
  cloudinary: {
    api: { resource: async () => ({ bytes: 10, format: 'pdf' }) },
    uploader: { destroy: async (id: string) => { await onDestroy?.(); if (broken.has(id)) throw new Error('storage down'); return { result: stored.delete(id) ? 'ok' : 'not found' }; } },
  },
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
  Object.assign(process.env, { MONGODB_URI: mongod.getUri(), PORTAL_ENABLED: 'true', CLOUDINARY_CLOUD_NAME: 'x', CLOUDINARY_API_KEY: 'x', CLOUDINARY_API_SECRET: 'x', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(() => { sent.length = 0; resendDown = false; });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const alice = { 'x-test-user': 'alice' }, bob = { 'x-test-user': 'bob' };
const amy = { 'x-test-user': 'amy', 'x-test-owner': 'alice' }, boss = { ...amy, 'x-test-user': 'boss', 'x-test-admin': '1' };
const { Project, DeliveryItem } = await import('../models/Work.js');
const { Approval } = await import('../models/Approval.js');
const { Invoice } = await import('../models/Invoice.js');
const { Notification } = await import('../models/Desk.js');
beforeEach(async () => { await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({}))); });

const { Contract, Expense, Task, AuditEvent } = await import('../models/Admin.js');
const { FileAsset } = await import('../models/FileAsset.js');
const { Handover } = await import('../models/Handover.js');
const { Retainer } = await import('../models/Retainer.js');
const { Membership } = await import('../models/Team.js');
const { runRemovals, holdsOn } = await import('../services/projectRemoval.js');
const { projectRemovals } = await import('../jobs/projectRemovals.js');
const { runOnce } = await import('../jobs/runner.js');
const flags = await import('../services/flags.js');
beforeEach(() => { stored.clear(); broken.clear(); onDestroy = null; flags.forgetFlags(); });

type P = { id: string };
type Who = Record<string, string>;
const DAY = 864e5, T0 = new Date('2026-09-01T12:00:00Z'), at = (d: number) => new Date(T0.getTime() + d * DAY);
const make = async (over: object = {}) => (await Project.create({ clerkUserId: 'alice', name: 'Coastline', status: 'cancelled', cancelledFrom: 'build', cancelledAt: T0, ...over } as never)) as unknown as P;
const now = async (p: P) => (await Project.findById(p.id))!;
const post = (p: P, what: string, who: Who = staff) => request(app).post(`/api/projects/${p.id}/${what}`).set(who);
const unhide = (p: P, who: Who = alice) => request(app).delete(`/api/projects/${p.id}/hide`).set(who);
const list = async (who: Who) => ((await request(app).get('/api/projects').set(who).expect(200)).body.data as { _id: string }[]).map((x) => x._id);
const told = async (id: string) => (await Notification.find({ clerkUserId: id }).sort({ _id: 1 }).lean()).map((n) => n.title);
const file = async (p: P, name: string) => { stored.add(name); return FileAsset.create({ clerkUserId: 'alice', uploadedBy: 'alice', projectId: p.id, name, publicId: name, resourceType: 'raw', bytes: 1 }); };
const bill = (status = 'issued', who = 'alice') => Invoice.create({ number: `HX-${Math.random()}`, clerkUserId: who, clientName: 'A', clientEmail: 'a@example.com', lineItems: [{ description: 'x', quantity: 1, unitAmount: 100 }], total: 100, currency: 'JMD', status, dueDate: at(0) } as never);

describe('a client tidying their own list', () => {
  it('takes it off for the whole account, deletes nothing, and can be undone', async () => {
    const p = await make(); await file(p, 'a.pdf');
    const r = await post(p, 'hide', alice).expect(200);
    expect(r.body.data.clientHiddenAt).toBeTruthy();
    const mine = (await request(app).get('/api/projects').set(amy).expect(200)).body.data[0];
    expect(mine.clientHiddenAt).toBeTruthy(); // marked, so the page can offer "Put back"
    expect(await list(staff)).toEqual([p.id]);
    expect((await now(p)).removedAt).toBeFalsy();
    await post(p, 'hide', alice).expect(200); // twice is fine, and is one line in the history
    await unhide(p).expect(200); await unhide(p).expect(200);
    expect((await now(p)).clientHiddenAt).toBeFalsy();
    expect(await AuditEvent.countDocuments({ action: { $in: ['project.hide', 'project.unhide'] } })).toBe(2);
    expect(stored.size).toBe(1);
  });
  it('is for the owner and team admins, on their own cancelled projects', async () => {
    const p = await make();
    await post(p, 'hide', amy).expect(403); await unhide(p, amy).expect(403);
    await post(p, 'hide', bob).expect(404); await post(p, 'hide', staff).expect(403);
    await post(p, 'hide', { ...boss, 'x-test-projects': 'a'.repeat(24) }).expect(404);
    await post(p, 'hide', boss).expect(200);
    for (const status of ['requested', 'build', 'paused', 'declined', 'launched']) await post(await make({ status, ...(status === 'declined' ? { brief: { type: 'Website', goal: 'A new site' } } : {}) }), 'hide', alice).expect(409);
    expect(await Project.countDocuments({ clientHiddenAt: { $exists: true } })).toBe(1);
  });
  it('comes back by itself when staff open the project again', async () => {
    const p = await make({ clientHiddenAt: at(1), restoredAt: at(2) });
    await request(app).patch(`/api/projects/${p.id}`).set(staff).send({ status: 'build' }).expect(200);
    const n = await now(p);
    expect([n.status, n.clientHiddenAt, n.cancelledAt, n.restoredAt]).toEqual(['build', undefined, undefined, undefined]);
  });
});

describe('staff removing one by hand', () => {
  it('leaves both lists, tells the client, and can be restored', async () => {
    const p = await make(); await file(p, 'a.pdf');
    await DeliveryItem.create({ clerkUserId: 'alice', quoteId: p.id, projectId: p.id, addonId: 'x', name: 'Blog', qty: 1, billing: 'one-time' });
    await Handover.create({ clerkUserId: 'alice', projectId: p.id });
    const r = await post(p, 'remove').expect(200);
    expect(+new Date(r.body.data.deletesAt) - +new Date(r.body.data.removedAt)).toBe(30 * DAY);
    expect(await list(alice)).toEqual([]); expect(await list(staff)).toEqual([]);
    await request(app).get(`/api/projects/${p.id}`).set(alice).expect(404);
    await request(app).get(`/api/projects/${p.id}`).set(staff).expect(200);
    for (const who of [alice, staff]) for (const path of ['/api/delivery', '/api/handover']) expect((await request(app).get(path).set(who).expect(200)).body.data).toEqual([]);
    expect((await request(app).get('/api/files').set(alice)).body.data).toHaveLength(1); // still theirs to download
    expect((await told('alice'))[0]).toBe('Coastline was removed from your projects');
    const first = (await now(p)).removedAt!;
    await post(p, 'remove').expect(200); // a double tap
    expect((await now(p)).removedAt).toEqual(first);
    expect(await told('alice')).toHaveLength(1);

    await post(p, 'restore').expect(200); await post(p, 'restore').expect(200);
    expect(await list(alice)).toEqual([p.id]);
    expect(await told('alice')).toEqual(['Coastline was removed from your projects', 'Coastline won’t be deleted']);
    expect((await request(app).get('/api/delivery').set(alice)).body.data).toHaveLength(1);
  });
  it('is only for staff and cancelled projects', async () => {
    const p = await make();
    for (const w of ['remove', 'restore']) { await post(p, w, alice).expect(403); await request(app).post(`/api/projects/${p.id}/${w}`).expect(401); }
    for (const path of ['removed', `${p.id}/holds`]) await request(app).get(`/api/projects/${path}`).set(alice).expect(403);
    for (const status of ['requested', 'pitch', 'build', 'paused', 'declined', 'launched']) await post(await make({ status }), 'remove').expect(409);
    await post({ id: 'a'.repeat(24) }, 'remove').expect(404);
    expect(await Project.countDocuments({ removedAt: { $exists: true } })).toBe(0);
  });
  it('can’t be changed until it is restored', async () => {
    const p = await make({ removedAt: new Date(), removedBy: 'staff' });
    const d = await DeliveryItem.create({ clerkUserId: 'alice', quoteId: p.id, projectId: p.id, addonId: 'x', name: 'Blog', qty: 1, billing: 'one-time' });
    await request(app).patch(`/api/projects/${p.id}`).set(staff).send({ status: 'build' }).expect(409);
    await request(app).put(`/api/handover/${p.id}`).set(staff).send({ checklist: [], guides: [] }).expect(409);
    await request(app).patch(`/api/delivery/${d.id}`).set(staff).send({ status: 'delivered' }).expect(409);
    await request(app).post('/api/files').set(alice).send({ publicId: 'hectyk/clients/alice/x', resourceType: 'raw', name: 'x', projectId: p.id }).expect(409);
    await post(p, 'hide', alice).expect(404);
    expect((await now(p)).status).toBe('cancelled');
  });
  it('lists what is waiting, soonest first, with what holds it up', async () => {
    const b = await make({ name: 'B', removedAt: at(5) }), a = await make({ name: 'A', removedAt: at(1), clerkUserId: 'bob' });
    await make({ name: 'Gone', removedAt: at(0), purgeStartedAt: at(30) }); await bill();
    const rows = (await request(app).get('/api/projects/removed').set(staff).expect(200)).body.data;
    expect(rows.map((r: { _id: string }) => r._id)).toEqual([a.id, b.id]);
    expect(rows.map((r: { holds: { kind: string }[] }) => r.holds.map((h) => h.kind))).toEqual([[], ['invoice']]);
  });
});

describe('the job', () => {
  it('removes on day 90 and deletes on day 120, not before', async () => {
    const p = await make(), young = await make({ name: 'Young', cancelledAt: at(20) }), live = await make({ name: 'Live', status: 'launched' });
    expect(await runRemovals(new Date(+at(90) - 1))).toBe('');
    expect(await runRemovals(at(90))).toBe('removed 1; deleted 0');
    expect((await now(p)).removedBy).toBe('auto');
    expect(await told('staff')).toEqual(['Removed a cancelled project']);
    expect(await runRemovals(at(91))).toBe('');
    expect(await runRemovals(new Date(+at(120) - 1))).toBe('removed 1; deleted 0'); // the younger one, on its own day 90
    expect(await runRemovals(at(120))).toBe('removed 0; deleted 1');
    expect((await now(p)).purgedAt).toBeTruthy();
    expect((await now(young)).purgedAt).toBeFalsy(); expect((await now(live)).removedAt).toBeFalsy();
    expect(await runRemovals(at(121))).toBe('');
  });
  it('starts the 90 days again after a restore', async () => {
    const p = await make();
    await runRemovals(at(90));
    await Project.updateOne({ _id: p.id }, { $set: { restoredAt: at(100) }, $unset: { removedAt: 1 } });
    expect((await now(p)).get('removesAt')).toEqual(at(190));
    expect(await runRemovals(at(189))).toBe(''); expect(await runRemovals(at(190))).toBe('removed 1; deleted 0');
  });
  it('waits for unpaid invoices, contracts out for signature and running plans, at both steps', async () => {
    const p = await make();
    const plan = { clientId: 'alice', clientName: 'A', clientEmail: 'a@example.com', title: 'Care', projectId: p.id, lines: [{ description: 'x', quantity: 1, unitAmount: 1 }], dayOfMonth: 1, status: 'active' };
    const cases: [string, () => Promise<{ deleteOne: () => unknown }>][] = [
      ['invoice', () => bill() as never], ['contract', () => Contract.create({ clientId: 'alice', projectId: p.id, title: 'C', status: 'sent' }) as never], ['plan', () => Retainer.create(plan as never) as never],
    ];
    for (const day of [90, 125]) {
      for (const [kind, add] of cases) {
        const x = await add();
        expect((await holdsOn(await now(p))).map((h) => h.kind)).toEqual([kind]);
        expect(await runRemovals(at(day))).toBe('');
        await x.deleteOne();
      }
      // None of these is waiting for anything.
      await bill('paid'); await bill('draft'); await bill('issued', 'bob');
      await Contract.create({ clientId: 'alice', projectId: p.id, title: 'C', status: 'signed' }); await Retainer.create({ ...plan, status: 'ended' } as never);
      expect(await runRemovals(at(day))).toBe(day === 90 ? 'removed 1; deleted 0' : 'removed 0; deleted 1');
    }
  });
  it('deletes the work and keeps the money, the contract, the receipt and a bare record', async () => {
    const p = await make({ removedAt: at(0), code: 'HP-TEST', cancelReason: 'secret reason', quoteId: 'b'.repeat(24), brief: { goal: 'secret goal' }, milestones: [{ title: 'Plan', done: true }] });
    const other = await make({ name: 'Other', status: 'build' });
    await file(p, 'design.png'); await file(other, 'other.png');
    const signed = await file(p, 'signed.pdf'), receipt = await file(p, 'receipt.pdf');
    await Contract.create({ clientId: 'alice', projectId: p.id, title: 'C', status: 'signed', fileId: signed.id });
    await Expense.create({ date: at(0), amount: 5, projectId: p.id, fileId: receipt.id, createdBy: 's' }); await bill('paid');
    for (const x of [p, other]) {
      await Task.create({ title: 't', projectId: x.id, createdBy: 's' }); await Handover.create({ clerkUserId: 'alice', projectId: x.id });
      await DeliveryItem.create({ clerkUserId: 'alice', quoteId: p.id, projectId: x.id, addonId: 'x', name: 'Blog', qty: 1, billing: 'one-time' });
      await Approval.create({ projectId: x.id, clerkUserId: 'alice', kind: 'design-review', title: 'D', previewUrl: 'https://x.test', sentTo: 'a@example.com', words: 'w', status: 'approved' });
    }
    await Membership.create({ ownerId: 'alice', memberId: 'amy', email: 'amy@example.com', allProjects: false, projectIds: [p.id, other.id] });
    expect(await runRemovals(at(30))).toBe('removed 0; deleted 1');

    expect([...stored].sort()).toEqual(['other.png', 'receipt.pdf', 'signed.pdf']);
    expect((await FileAsset.find().lean()).map((f) => f.name).sort()).toEqual(['other.png', 'receipt.pdf', 'signed.pdf']);
    for (const M of [Task, Handover, DeliveryItem, Approval] as unknown as { find: () => { lean: () => Promise<{ projectId: unknown }[]> } }[]) expect((await M.find().lean()).map((x) => String(x.projectId))).toEqual([other.id]);
    expect((await Membership.findOne())!.projectIds).toEqual([other.id]);
    expect([await Contract.countDocuments(), await Expense.countDocuments(), await Invoice.countDocuments()]).toEqual([1, 1, 1]);
    const left = (await Project.findById(p.id).lean())!;
    expect(left).toMatchObject({ name: 'Coastline', clerkUserId: 'alice', status: 'cancelled', cancelledFrom: 'build', milestones: [] });
    expect(JSON.stringify(left)).not.toMatch(/secret|HP-TEST/);
    // Nobody can open it, and it can't be brought back.
    for (const who of [alice, staff]) await request(app).get(`/api/projects/${p.id}`).set(who).expect(404);
    for (const w of ['restore', 'remove']) await post(p, w).expect(404);
    await request(app).patch(`/api/projects/${p.id}`).set(staff).send({ status: 'build' }).expect(404);
    expect((await request(app).get('/api/projects/removed').set(staff)).body.data).toEqual([]);
  });
  it('finishes a deletion that failed half way, and doesn’t hold up the others', async () => {
    const p = await make({ removedAt: at(0) }), q = await make({ name: 'Q', removedAt: at(1), clerkUserId: 'bob' });
    await file(p, 'a.pdf'); await file(p, 'b.pdf'); broken.add('b.pdf');
    await expect(runRemovals(at(40))).rejects.toThrow('1 project could not');
    expect((await now(q)).purgedAt).toBeTruthy();
    expect((await now(p)).purgedAt).toBeFalsy();
    expect(await FileAsset.countDocuments()).toBe(1); // the one storage still has is still on record
    await post(p, 'restore').expect(404);
    broken.clear(); await bill(); // even if something new is owed: it has already begun
    expect(await runRemovals(at(41))).toBe('removed 0; deleted 1');
    expect([stored.size, await FileAsset.countDocuments()]).toEqual([0, 0]);
  });
  it('a restore and a deletion can’t both win', async () => {
    const p = await make({ removedAt: at(0) }); await file(p, 'a.pdf');
    let during = 0;
    onDestroy = async () => { during = (await post(p, 'restore')).status; };
    await runRemovals(at(30));
    expect(during).toBe(404); expect((await now(p)).purgedAt).toBeTruthy();
    for (let i = 0; i < 8; i++) {
      onDestroy = null; stored.clear();
      const x = await make({ name: `R${i}`, removedAt: at(0) }); await file(x, `r${i}`);
      const [r] = await Promise.all([post(x, 'restore'), runRemovals(at(30))]);
      const n = await now(x);
      expect(r.status === 200).toBe(!n.purgedAt); expect(stored.size).toBe(n.purgedAt ? 0 : 1);
    }
  });
  it('rests while its switch is off', async () => {
    const p = await make();
    await flags.setFlag('project-removals', false, undefined, 'boss');
    expect(await runOnce(projectRemovals, 'me', at(200))).toBeNull(); expect((await now(p)).removedAt).toBeFalsy();
    await flags.setFlag('project-removals', true, undefined, 'boss');
    expect(await runOnce(projectRemovals, 'me', at(200))).toBe('removed 1; deleted 0');
  });
  it('someone whose cancelled project was deleted is still not a new client', async () => {
    const { Offer } = await import('../models/Offer.js'), { recordEngagement } = await import('../services/offers.js'), t = Date.now();
    await Offer.create({ name: 'Launch', amount: 5000, startsAt: new Date(t - DAY), endsAt: new Date(t + DAY) });
    await make({ removedAt: new Date(t - 40 * DAY), createdAt: new Date(t - 200 * DAY) });
    expect(await runRemovals()).toBe('removed 0; deleted 1');
    expect(await recordEngagement({ account: 'alice' }, 'meeting')).toBeNull();
    expect(await recordEngagement({ account: 'someone_new' }, 'meeting')).toBeTruthy();
  });
});
