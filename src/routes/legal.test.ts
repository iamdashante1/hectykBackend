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
vi.mock('../services/email.js', () => ({ teamAddress: () => 'team@app.test', sendTemplate: async (o: any) => { if (o.to.startsWith('broken')) return { status: 'failed', error: 'no' }; mail.push(o); return { status: 'accepted', providerId: 'x' }; } }));

let mongod: MongoMemoryServer, app: import('express').Express;
const { Agreement, LegalNotice } = await import('../models/Agreement.js');
const { Ban } = await import('../models/Ban.js');
const { Closure } = await import('../models/Closure.js');
const { Membership } = await import('../models/Team.js');
const { Notification, SupportRequest } = await import('../models/Desk.js');
const { EmailLog } = await import('../models/EmailLog.js');
const { ClientNote, AuditEvent } = await import('../models/Admin.js');
const { Invoice } = await import('../models/Invoice.js');
const { Project } = await import('../models/Work.js');
const { Quote } = await import('../models/Quote.js');
const { FileAsset } = await import('../models/FileAsset.js');
const { forgetUser } = await import('../services/accounts.js');
const { agree, approve, askAdmins, askFor, LEGAL, newer, progress, sendAnnouncements } = await import('../services/legal.js');

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

let n = 0, me = '';
const login = (id: string, o: Partial<Login> = {}) => { clerk.people.set(id, { id, password: 'right-pass', email: `${id}@example.com`, first: 'Alex', ...o }); return id; };
const as = (id = me, role?: string) => ({ 'x-test-user': id, ...(role ? { 'x-test-role': role } : {}) });
const ask = async (id = me, role?: string) => (await request(app).get('/api/legal').set(as(id, role)).expect(200)).body.data.ask;
const say = (body: object, id = me, role?: string) => request(app).post('/api/legal/agree').set(as(id, role)).send(body);
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  clerk.people.clear(); clerk.down = false; mail.length = 0;
  me = login(`user_${++n}`);
});

describe('agreeing to the Terms and Privacy Policy', () => {
  it('needs a sign-in, and asks someone who never agreed', async () => {
    await request(app).get('/api/legal').expect(401);
    await request(app).post('/api/legal/agree').send({ version: LEGAL.version, how: 'portal' }).expect(401);
    expect(await ask()).toMatchObject({ kind: 'first', documents: ['terms', 'privacy'] });
  });

  it('saves the first agreement with the time and where it came from, and never changes it', async () => {
    await say({ version: LEGAL.version, how: 'portal' }).set('user-agent', 'Phone').expect(200);
    const first = (await Agreement.find({ clerkUserId: me }).lean());
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ version: LEGAL.version, how: 'portal', userAgent: 'Phone' });
    expect(first[0]!.ip).toBeTruthy(); expect(first[0]!.at).toBeInstanceOf(Date);
    expect(await ask()).toBeNull();
    await Promise.all([1, 2, 3].map(() => say({ version: LEGAL.version, how: 'sign-up' }).expect(200)));
    expect(await Agreement.find({ clerkUserId: me }).lean()).toEqual(first);
  });

  it('refuses another version, and ignores whose agreement or time the request claims', async () => {
    const r = await say({ version: '1.0', how: 'portal' }).expect(409);
    expect(r.body.error.code).toBe('other_version');
    await say({ version: LEGAL.version, how: 'telepathy' }).expect(422);
    expect(await Agreement.countDocuments()).toBe(0);
    await say({ version: LEGAL.version, how: 'portal', clerkUserId: 'someone_else', at: '2020-01-01' }).expect(200);
    const a = (await Agreement.findOne().lean())!;
    expect(a.clerkUserId).toBe(me); expect(a.at.getFullYear()).toBeGreaterThan(2020);
  });

  it('asks each team member for themselves, and never staff', async () => {
    const mate = login('mate'), boss = login('boss', { role: 'admin' });
    await Membership.create({ ownerId: me, memberId: mate, email: 'mate@example.com' });
    await say({ version: LEGAL.version, how: 'portal' }).expect(200);
    expect(await ask(mate)).toMatchObject({ kind: 'first' });
    expect(await ask(boss, 'admin')).toBeNull();
    await say({ version: LEGAL.version, how: 'portal' }, boss, 'admin').expect(403);
  });

  it('says nothing to suspended or closing accounts, which see their own screen', async () => {
    await Closure.create({ clerkUserId: me, closesAt: new Date(Date.now() + 1e9), clearsAt: new Date(Date.now() + 2e9) });
    expect((await request(app).get('/api/legal').set(as())).status).toBe(403);
    const out = login('out');
    await Ban.create({ clerkUserId: out, emailHashes: ['x'], reason: 'Unpaid invoices', by: 'boss' });
    expect((await request(app).get('/api/legal').set(as(out))).status).toBe(403);
  });

  it('keeps the version and date when an account is cleared, without the address and browser', async () => {
    await say({ version: LEGAL.version, how: 'portal' }).set('user-agent', 'Phone').expect(200);
    await forgetUser(me);
    const a = (await Agreement.findOne({ clerkUserId: me }).lean())!;
    expect(a).toMatchObject({ version: LEGAL.version }); expect(a.at).toBeInstanceOf(Date);
    expect(a.ip).toBeUndefined(); expect(a.userAgent).toBeUndefined();
  });
});

describe('a later change', () => {
  const who = () => ({ clerkUserId: me, ip: '1.1.1.1', userAgent: 'x' });
  const next = { ...LEGAL, version: '4.1', changes: [...LEGAL.changes, { version: '4.0', effective: '2027-03-01', documents: ['terms' as const], summary: ['Late fees changed.'] }] };
  const before = new Date('2027-03-01T04:59:00Z'), after = new Date('2027-03-01T05:00:00Z'); // midnight in Jamaica

  it('stays quiet until it is approved, may wait until it takes effect, and then has to be answered', async () => {
    await agree(who(), LEGAL.version, 'portal');
    expect(await askFor(me, after, next)).toBeNull();
    await LegalNotice.create({ _id: '4.0', askedAt: new Date() });
    expect(await askFor(me, after, next)).toBeNull();
    await LegalNotice.updateOne({ _id: '4.0' }, { $set: { approvedAt: new Date() } });
    expect(await askFor(me, before, next)).toMatchObject({ kind: 'upcoming', effective: '2027-03-01', documents: ['terms'], summary: ['Late fees changed.'] });
    expect(await askFor(me, after, next)).toMatchObject({ kind: 'changed' });
    await agree(who(), '4.1', 'portal', next);
    expect(await askFor(me, after, next)).toBeNull();
    expect(await Agreement.countDocuments({ clerkUserId: me })).toBe(2); // the earlier one is kept
  });

  it('is not raised by a small wording fix', async () => {
    await agree(who(), LEGAL.version, 'portal');
    expect(await askFor(me, after, { ...LEGAL, version: '3.1' })).toBeNull();
  });

  it('orders versions by number, and the list matches the current version', () => {
    expect(newer('3.10', '3.9')).toBeGreaterThan(0); expect(newer('3.0', '3')).toBe(0); expect(newer('2.9', '3.0')).toBeLessThan(0);
    expect(LEGAL.changes.filter((c) => newer(c.version, LEGAL.version) > 0)).toEqual([]);
    expect(LEGAL.changes.filter((c) => !c.first && !c.summary.length)).toEqual([]); // every change says what changed
    expect(LEGAL.changes.map((c) => c.version)).toEqual(LEGAL.changes.map((c) => c.version).sort(newer));
  });
});

describe('announcing a change', () => {
  const next = { ...LEGAL, version: '4.0', changes: [...LEGAL.changes, { version: '4.0', effective: '2027-03-01', documents: ['terms' as const], summary: ['Late fees changed.', 'Care plans changed.'] }] };
  const now = new Date('2027-02-10T12:00:00Z');

  it('tells admins only, once, and nothing reaches a client before one of them approves', async () => {
    login('boss', { role: 'admin' }); login('helper', { role: 'team' });
    expect(await askAdmins(now, next)).toBe(1); expect(await askAdmins(now, next)).toBe(0);
    const told = await Notification.find().lean();
    expect(told.map((x) => x.clerkUserId)).toEqual(['boss']); expect(told[0]).toMatchObject({ url: '/(app)/legal' });
    await sendAnnouncements(now, next);
    expect(mail).toEqual([]);
    expect((await progress(now, next)).changes[0]).toMatchObject({ state: 'waiting', sent: 0 });
  });

  it('asks again later when the admins can’t be looked up', async () => {
    login('boss', { role: 'admin' }); clerk.down = true;
    await expect(askAdmins(now, next)).rejects.toThrow();
    clerk.down = false;
    expect(await askAdmins(now, next)).toBe(1);
  });

  it('does not announce the version everyone was first asked about', async () => {
    login('boss', { role: 'admin' });
    expect(await askAdmins(now, LEGAL)).toBe(0); expect((await progress(now, LEGAL)).changes).toEqual([]);
  });

  it('refuses less than a week’s notice, and versions that don’t exist', async () => {
    await expect(approve('4.0', 'boss', new Date('2027-02-23T12:00:00Z'), next)).rejects.toMatchObject({ code: 'too_late' });
    await expect(approve('9.9', 'boss', now, next)).rejects.toMatchObject({ status: 404 });
    expect(await LegalNotice.countDocuments({ approvedAt: { $exists: true } })).toBe(0);
  });

  it('emails each client once, not staff, suspended or closed accounts, and tries failures again', async () => {
    login('boss', { role: 'admin' }); login('broken'); const out = login('out2'), gone = login('gone');
    await Ban.create({ clerkUserId: out, reason: 'x', by: 'boss' });
    await Closure.create({ clerkUserId: gone, state: 'closed', closesAt: now, clearsAt: now });
    await askAdmins(now, next);
    await Promise.all([approve('4.0', 'boss', now, next), approve('4.0', 'other', now, next)]);
    await sendAnnouncements(now, next); await sendAnnouncements(now, next);
    expect(mail.map((m) => [m.to, m.template])).toEqual([[`${me}@example.com`, 'legal-update']]);
    expect(mail[0]!.data).toMatchObject({ legal_documents: 'Terms & Conditions', effective_date: 'March 1, 2027', change_1: 'Late fees changed.', change_2: 'Care plans changed.' });
    expect((await progress(now, next)).changes[0]).toMatchObject({ state: 'sending', sent: 1, failed: 1, agreed: 0 });
    clerk.people.get('broken').email = 'fixed@example.com';
    await sendAnnouncements(now, next);
    expect(mail).toHaveLength(2); expect(await EmailLog.countDocuments({ status: 'failed' })).toBe(0);
    await agree({ clerkUserId: me, ip: '', userAgent: '' }, '4.0', 'portal', next);
    expect((await progress(now, next)).changes[0]).toMatchObject({ state: 'sent', sent: 2, failed: 0, agreed: 1 });
  });

  it('is for admins', async () => {
    login('boss', { role: 'admin' }); login('helper', { role: 'team' });
    expect((await request(app).get('/api/staff/legal').set(as('helper', 'team'))).status).toBe(403);
    expect((await request(app).post('/api/staff/legal/3.0/approve').set(as('helper', 'team'))).status).toBe(403);
    expect((await request(app).post('/api/staff/legal/3.0/approve').set(as())).status).toBe(403);
    expect((await request(app).get('/api/staff/legal').set(as('boss', 'admin'))).body.data).toMatchObject({ version: LEGAL.version, people: 1, agreed: 0, changes: [] });
    expect((await request(app).post('/api/staff/legal/3.0/approve').set(as('boss', 'admin'))).status).toBe(404);
  });
});

describe('a copy of your data', () => {
  const line = { kind: 'tier' as const, id: 'lite', unit: 'project', name: 'Essential', qty: 1, unitPrice: 15000, lineTotal: 15000, billing: 'one-time' as const };
  const totals = { tierId: 'lite', lines: [line], oneTimeTotal: 15000, monthlyTotal: 0, catalogVersion: 2 };
  const get = (id = me, role?: string) => request(app).get('/api/me/export').set(as(id, role));
  const invoice = (number: string, clerkUserId: string, status: 'draft' | 'issued') => Invoice.create({ number, clerkUserId, status, clientName: 'Alex', clientEmail: 'a@example.com', currency: 'JMD', lineItems: [{ description: 'Deposit', quantity: 1, unitAmount: 750000 }], total: 750000 });
  const fill = async () => {
    const mine = await Project.create({ clerkUserId: me, name: 'My shop <script>alert(1)</script>', status: 'design', code: 'HX-SECRET-CODE' });
    await Project.create({ clerkUserId: me, name: 'PITCH-DRAFT', status: 'pitch' });
    await Project.create({ clerkUserId: 'stranger', name: 'STRANGERS-PROJECT' });
    await invoice('HX-1', me, 'issued'); await invoice('DRAFT-INVOICE', me, 'draft'); await invoice('STRANGERS-INVOICE', 'stranger', 'issued');
    await ClientNote.create({ clientId: me, body: 'STAFF-NOTE', createdBy: 'boss' });
    await SupportRequest.create({ ref: 'S-1', clerkUserId: me, email: 'a@example.com', subject: 'Help', message: 'My form is broken' });
    await SupportRequest.create({ ref: 'S-2', clerkUserId: 'stranger', email: 'b@example.com', subject: 'STRANGERS-TICKET', message: 'x' });
    await Quote.create({ number: 'Q-SENT', clientId: me, status: 'proposed', contact: { name: 'Alex', email: 'a@example.com' }, ...totals, viewTokenHash: 'TOKEN-HASH', versions: [{ n: 1, ...totals, notes: 'ok', sentAt: new Date() }, { n: 2, ...totals, lines: [{ ...line, name: 'UNSENT-VERSION' }] }] });
    await Quote.create({ number: 'Q-UNSENT', clientId: me, status: 'requested', contact: { name: 'Alex', email: 'a@example.com' }, ...totals, versions: [{ n: 1, ...totals }] });
    await FileAsset.create({ clerkUserId: me, uploadedBy: 'other-member', projectId: 'p-other', name: 'plans.pdf', publicId: 'PRIVATE-FILE-PATH', resourceType: 'raw', bytes: 2048 });
    return mine;
  };
  const never = ['PITCH-DRAFT', 'DRAFT-INVOICE', 'STAFF-NOTE', 'STRANGERS', 'HX-SECRET-CODE', 'UNSENT', 'TOKEN-HASH', 'PRIVATE-FILE-PATH', '<script'];

  it('has what the client can see, and nothing they can’t', async () => {
    await fill();
    const r = await get();
    expect(r.status).toBe(200); expect(r.headers['cache-control']).toBe('no-store');
    const { html, name } = r.body.data;
    expect(name).toMatch(/^hectyk-data-\d{4}-\d\d-\d\d\.html$/);
    for (const s of ['My shop &#60;script&#62;', 'HX-1', 'My form is broken', 'Q-SENT', 'Essential', 'plans.pdf', `${me}@example.com`]) expect(html).toContain(s);
    for (const s of never) expect(html).not.toContain(s);
    expect(await AuditEvent.countDocuments({ action: 'account.export', entityId: me })).toBe(1);
  });

  it('keeps to what a team member may see', async () => {
    const mine = await fill(), mate = login('mate2');
    const m = await Membership.create({ ownerId: me, memberId: mate, email: 'mate2@example.com', allProjects: false, projectIds: [] });
    let html = (await get(mate)).body.data.html as string;
    for (const s of [...never, 'HX-1', 'Q-SENT', 'My shop', 'plans.pdf', 'Invoices and payments']) expect(html).not.toContain(s);
    m.set({ allProjects: false, projectIds: [mine._id], canBill: true }); await m.save();
    html = (await get(mate)).body.data.html;
    for (const s of ['HX-1', 'Q-SENT', 'My shop']) expect(html).toContain(s);
    for (const s of [...never, 'plans.pdf']) expect(html).not.toContain(s);
  });

  it('is refused to visitors, staff and suspended accounts, and limited each day', async () => {
    expect((await request(app).get('/api/me/export')).status).toBe(401);
    expect((await get(login('boss', { role: 'admin' }), 'admin')).status).toBe(403);
    const out = login('out3'); await Ban.create({ clerkUserId: out, reason: 'x', by: 'boss' });
    expect((await get(out)).status).toBe(403);
    const got = []; for (let i = 0; i < 6; i++) got.push((await get()).status);
    expect(got).toEqual([200, 200, 200, 200, 200, 429]);
  });
});
