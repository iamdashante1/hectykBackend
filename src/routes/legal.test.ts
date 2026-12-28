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
const { Agreement, LegalNotice, LegalSignOut } = await import('../models/Agreement.js');
const { Ban } = await import('../models/Ban.js');
const { Closure } = await import('../models/Closure.js');
const { Membership } = await import('../models/Team.js');
const { Notification, SupportRequest } = await import('../models/Desk.js');
const { EmailLog } = await import('../models/EmailLog.js');
const { Client, ClientNote, AuditEvent } = await import('../models/Admin.js');
const { Invoice } = await import('../models/Invoice.js');
const { Project } = await import('../models/Work.js');
const { Quote } = await import('../models/Quote.js');
const { FileAsset } = await import('../models/FileAsset.js');
const { moveRecords } = await import('../services/projectClaims.js');
const { forgetUser } = await import('../services/accounts.js');
const { agree, approve, askAdmins, askFor, LEGAL, LEGAL_TEXTS, newer, progress, recordFor, sendAnnouncements, signedOutInstead, standings, waitingForApproval } = await import('../services/legal.js');

/** Only the version everyone was first asked about, so these tests don't depend on what is being announced now. */
const BASE = { ...LEGAL, changes: LEGAL.changes.filter((c) => c.first) };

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
  const next = { ...BASE, version: '4.1', changes: [...BASE.changes, { version: '4.0', effective: '2027-03-01', documents: ['terms' as const], summary: ['Late fees changed.'] }] };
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

  it('3.2 asks everyone who agreed to 3.0 or 3.1, once it is announced', async () => {
    const c = LEGAL.changes.find((x) => x.version === '3.2')!, on = new Date('2026-12-28T12:00:00Z');
    const mate = login('mate31');
    await Agreement.create([{ clerkUserId: me, version: '3.0', how: 'portal', at: on }, { clerkUserId: mate, version: '3.1', how: 'portal', at: on }]);
    for (const id of [me, mate]) expect(await askFor(id, on)).toBeNull();
    await approve('3.2', 'boss', on);
    for (const id of [me, mate]) {
      expect(await askFor(id, on)).toMatchObject({ kind: 'upcoming', effective: c.effective, summary: c.summary });
      expect(await askFor(id, new Date(`${c.effective}T12:00:00Z`))).toMatchObject({ kind: 'changed' });
    }
    await sendAnnouncements(on);
    expect(mail.map((m) => m.template)).toEqual(['legal-update', 'legal-update']);
    expect((await progress(on)).changes[0]!.preview!.text).toContain(c.summary.at(-1)!);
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

describe('who agreed to what', () => {
  const next = { ...BASE, version: '4.0', changes: [...BASE.changes, { version: '4.0', effective: '2027-03-01', documents: ['terms' as const], summary: ['Late fees changed.'] }] };
  const after = new Date('2027-03-02T12:00:00Z');
  const person = async (id: string, now = after, legal = next) => (await standings(now, legal)).people.find((p) => p.id === id)!;
  const signOut = (id = me, version = LEGAL.version, role?: string) => request(app).post('/api/legal/sign-out').set(as(id, role)).send({ version });

  it('keeps the wording of every version anyone could have agreed to', () => {
    for (const v of [LEGAL.version, ...LEGAL.changes.map((c) => c.version)]) {
      for (const d of ['terms', 'privacy'] as const) expect(LEGAL_TEXTS[v]?.[d].sections.length, `${v} ${d}: run npm run catalog in Frontend`).toBeGreaterThan(5);
    }
    expect(LEGAL_TEXTS[LEGAL.version]!.effective).toBe(LEGAL.effective);
  });

  it('lists every client by the version they agreed to, not staff', async () => {
    login('boss', { role: 'admin' }); const old = login('old'), small = login('small');
    await agree({ clerkUserId: me, ip: '1.1.1.1', userAgent: 'x' }, '4.0', 'portal', next);
    await Agreement.create({ clerkUserId: old, version: '3.0', how: 'sign-up', at: new Date() });
    const list = await standings(after, next);
    expect(list.version).toBe('4.0');
    expect(list.people.map((p) => [p.id, p.state])).toEqual([[me, 'latest'], [old, 'older'], [small, 'never']]);
    expect(list.people[0]!.agreements).toMatchObject([{ version: '4.0', how: 'portal' }]);
    expect(JSON.stringify(list)).not.toContain('1.1.1.1');
  });

  it('says whether an older version will be asked about: only once the change is announced', async () => {
    await Agreement.create({ clerkUserId: me, version: '3.0', how: 'portal', at: new Date() });
    expect(await person(me)).toMatchObject({ state: 'older', asked: false });
    await LegalNotice.create({ _id: '4.0', approvedAt: new Date() });
    expect(await person(me)).toMatchObject({ state: 'older', asked: true });
    expect(await person(login('new'))).toMatchObject({ state: 'never', asked: true });
  });

  it('records signing out instead of agreeing, how often, and keeps it beside a later yes', async () => {
    await signOut().expect(204); await signOut().expect(204);
    expect(await LegalSignOut.find().lean()).toMatchObject([{ clerkUserId: me, version: LEGAL.version, times: 2 }]);
    await say({ version: LEGAL.version, how: 'portal' }).expect(200);
    await signOut().expect(204); // nothing left to agree to: an ordinary sign-out
    const p = await person(me, new Date(), LEGAL);
    expect(p).toMatchObject({ state: 'latest', signOuts: [{ version: LEGAL.version, times: 2 }] });
    expect(p.agreements).toHaveLength(1);
  });

  it('counts two tabs signing out at once, and ignores a version that isn’t being asked about', async () => {
    await LegalSignOut.init();
    await Promise.all([1, 2, 3].map(() => signedOutInstead(me, LEGAL.version)));
    expect(await LegalSignOut.find().lean()).toMatchObject([{ times: 3 }]);
    await signOut(me, '1.0').expect(204);
    expect(await LegalSignOut.countDocuments()).toBe(1);
  });

  it('shows the list and the wording to admins only', async () => {
    login('boss', { role: 'admin' }); login('helper', { role: 'team' });
    for (const path of ['people', `texts/${LEGAL.version}`]) {
      await request(app).get(`/api/staff/legal/${path}`).expect(401);
      await request(app).get(`/api/staff/legal/${path}`).set(as()).expect(403);
      await request(app).get(`/api/staff/legal/${path}`).set(as('helper', 'team')).expect(403);
      await request(app).get(`/api/staff/legal/${path}`).set(as('boss', 'admin')).expect(200);
    }
    const old = (await request(app).get('/api/staff/legal/texts/3.0').set(as('boss', 'admin'))).body.data;
    expect(old).toMatchObject({ version: '3.0', effective: '2026-12-16' });
    expect(JSON.stringify(old)).not.toBe(JSON.stringify({ version: '3.0', ...LEGAL_TEXTS['3.1'] }));
    expect((await request(app).get('/api/legal/versions/3.0').expect(200)).body.data).toEqual(old); // anyone, without signing in
    await request(app).get('/api/legal/versions/constructor').expect(404);
    for (const v of ['9.9', 'constructor']) await request(app).get(`/api/staff/legal/texts/${v}`).set(as('boss', 'admin')).expect(404);
    await request(app).post('/api/legal/sign-out').send({ version: LEGAL.version }).expect(401);
    await signOut('boss', LEGAL.version, 'admin').expect(403);
  });
});

describe('what waits for an admin', () => {
  const next = { ...BASE, version: '4.0', changes: [...BASE.changes, { version: '4.0', effective: '2027-03-01', documents: ['terms' as const], summary: ['Late fees changed.'] }] };

  it('gives the last whole day to approve, and says when it is too late', async () => {
    // 1 March less seven days is the start of 22 February in Jamaica, so 21 February is the last day.
    const last = new Date('2027-02-22T04:59:00Z'), over = new Date('2027-02-22T05:01:00Z');
    expect(await waitingForApproval(last, next)).toEqual([{ version: '4.0', documents: 'Terms & Conditions', effective: '2027-03-01', approveBy: '2027-02-21', late: false }]);
    expect(await waitingForApproval(over, next)).toMatchObject([{ late: true }]);
    await expect(approve('4.0', 'boss', over, next)).rejects.toMatchObject({ code: 'too_late' });
    await approve('4.0', 'boss', last, next);
    expect(await waitingForApproval(last, next)).toEqual([]);
  });

  it('is on Home for admins, not for the rest of the team', async () => {
    login('boss', { role: 'admin' }); login('helper', { role: 'team' });
    const legal = async (id: string, role: string) => (await request(app).get('/api/staff/queues').set(as(id, role)).expect(200)).body.data.legal;
    expect(await legal('boss', 'admin')).toHaveLength(LEGAL.changes.filter((c) => !c.first).length);
    expect(await legal('helper', 'team')).toEqual([]);
  });
});

describe('our own team', () => {
  const mine = (id: string, role: string) => request(app).get('/api/staff/legal/mine').set(as(id, role));

  it('is asked in the app with the wording, agrees for themselves, and isn’t counted as a client', async () => {
    login('boss', { role: 'admin' }); login('helper', { role: 'team' });
    await mine(me, 'client').expect(403);
    const first = (await mine('helper', 'team').expect(200)).body.data;
    expect(first).toMatchObject({ version: LEGAL.version, ask: { kind: 'first' }, text: { version: LEGAL.version } });
    await request(app).post('/api/staff/legal/mine/sign-out').set(as('helper', 'team')).send({ version: LEGAL.version }).expect(204);
    await request(app).post('/api/staff/legal/mine/agree').set(as('helper', 'team')).send({ version: '1.0' }).expect(409);
    await request(app).post('/api/staff/legal/mine/agree').set(as('helper', 'team')).send({ version: LEGAL.version }).expect(200);
    expect((await mine('helper', 'team')).body.data).toEqual({ version: LEGAL.version, ask: null });
    expect((await mine('boss', 'admin')).body.data.ask).toMatchObject({ kind: 'first' });
    const list = await standings();
    expect(list.people.map((p) => p.id)).toEqual([me]);
    expect(list.team).toMatchObject([{ id: 'boss', state: 'never' }, { id: 'helper', state: 'latest', agreements: [{ how: 'app' }], signOuts: [{ times: 1 }] }]);
    expect(await progress()).toMatchObject({ people: 1, agreed: 0 });
  });
});

describe('recording a client’s approval', () => {
  const now = new Date(`${LEGAL.updated}T20:00:00Z`);
  const good = { version: LEGAL.version, method: 'paper' as const, date: LEGAL.updated, note: 'Signed copy in the office folder' };
  const post = (id: string, body: object, by = 'boss', role = 'admin') => request(app).post(`/api/staff/legal/people/${id}/record`).set(as(by, role)).send(body);
  beforeEach(() => { login('boss', { role: 'admin', first: 'Dana' }); login('helper', { role: 'team' }); });

  it('says who wrote it down, how and where the proof is, stops the portal asking, and is audited', async () => {
    await request(app).post(`/api/staff/legal/people/${me}/record`).send(good).expect(401);
    await post(me, good, 'helper', 'team').expect(403);
    await post(me, good, me, 'client').expect(403);
    const list = (await post(me, good).expect(201)).body.data;
    expect(list.people[0]).toMatchObject({ state: 'latest', asked: false, agreements: [{ how: 'recorded', recorded: { by: 'Dana', method: 'paper', note: good.note } }] });
    expect(await ask()).toBeNull();
    expect(await AuditEvent.findOne({ action: 'legal.record' }).lean()).toMatchObject({ actorId: 'boss', entityId: me });
    const html = (await request(app).get('/api/me/export').set(as()).expect(200)).body.data.html;
    expect(html).toContain('You told us on paper, and Hectyk recorded it');
    await forgetUser(me);
    expect((await Agreement.findOne({ clerkUserId: me }).lean())!.note).toBeUndefined();
  });

  it('never replaces what the client did themselves, and is saved once', async () => {
    await say({ version: LEGAL.version, how: 'portal' }).expect(200);
    expect((await post(me, good).expect(409)).body.error.code).toBe('already_agreed');
    expect(await Agreement.find().lean()).toMatchObject([{ how: 'portal' }]);
    const other = login('other');
    await Agreement.init();
    expect((await Promise.all([post(other, good), post(other, good)])).map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('refuses another version, a day to come, a day before the wording existed, no note, staff and strangers', async () => {
    const dayAfter = (n: number) => new Date(now.getTime() + n * 864e5).toISOString().slice(0, 10);
    await expect(recordFor(me, 'boss', { ...good, version: '3.0' }, now)).rejects.toMatchObject({ code: 'other_version' });
    await expect(recordFor(me, 'boss', { ...good, date: dayAfter(1) }, now)).rejects.toMatchObject({ code: 'future_date' });
    await expect(recordFor(me, 'boss', { ...good, date: dayAfter(-1) }, now)).rejects.toMatchObject({ code: 'too_early' });
    await post(me, { ...good, note: ' ' }).expect(422); await post(me, { ...good, method: 'telepathy' }).expect(422); await post(me, { ...good, date: 'soon' }).expect(422);
    for (const id of ['helper', 'nobody', 'local_64b000000000000000000000']) await post(id, good).expect(404);
    expect(await Agreement.countDocuments()).toBe(0);
  });

  it('works for a client without an account, and moves with them without touching their own', async () => {
    const c = await Client.create({ name: 'Corner Shop', createdBy: 'boss' }), id = `local_${c.id}`;
    const shop = (await post(id, good).expect(201)).body.data.people.find((p: { id: string }) => p.id === id);
    expect(shop).toMatchObject({ name: 'Corner Shop', local: true, state: 'latest', asked: false });
    await moveRecords(id, me);
    expect(await ask()).toBeNull();
    expect(await Agreement.find().lean()).toMatchObject([{ clerkUserId: me, how: 'recorded' }]);
    const mate = login('mate2');
    await say({ version: LEGAL.version, how: 'sign-up' }, mate).expect(200);
    await Agreement.create({ clerkUserId: 'local_x', version: LEGAL.version, how: 'recorded', at: now });
    await moveRecords('local_x', mate);
    expect(await Agreement.find({ clerkUserId: mate }).lean()).toMatchObject([{ how: 'sign-up' }]);
  });
});

describe('announcing a change', () => {
  const next = { ...BASE, version: '4.0', changes: [...BASE.changes, { version: '4.0', effective: '2027-03-01', documents: ['terms' as const], summary: ['Late fees changed.', 'Care plans changed.'] }] };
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
    expect(await askAdmins(now, BASE)).toBe(0); expect((await progress(now, BASE)).changes).toEqual([]);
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
    expect((await request(app).get('/api/staff/legal').set(as('boss', 'admin'))).body.data).toMatchObject({ version: LEGAL.version, people: 1, agreed: 0 });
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

describe('two changes close together', () => {
  // 3.2 is already announced when a 3.3 with the referral terms is published.
  const change = (version: string, effective: string, text: string) => ({ version, effective, documents: ['terms' as const, 'privacy' as const], summary: [text] });
  const both = { version: '3.3', effective: '2027-02-01', updated: '2027-01-18', changes: [{ ...change('3.0', '2026-12-25', ''), first: true, summary: [] }, change('3.2', '2027-01-15', 'ownership'), change('3.3', '2027-02-01', 'referrals')] };
  const between = new Date('2027-01-25T15:00:00Z'), after = new Date('2027-02-02T15:00:00Z');
  it('asks each person once, about what is new to them, with the right date', async () => {
    for (const v of ['3.2', '3.3']) await LegalNotice.updateOne({ _id: v }, { $set: { approvedAt: new Date('2027-01-18') } }, { upsert: true });
    const agreed = async (v?: string) => { const id = `two-${v ?? 'none'}`; if (v) await Agreement.create({ clerkUserId: id, version: v, how: 'portal', at: new Date() }); return id; };
    expect(await askFor(await agreed(), between, both)).toMatchObject({ kind: 'first', effective: '2027-02-01' });
    for (const v of ['3.0', '3.1']) expect(await askFor(await agreed(v), between, both)).toMatchObject({ kind: 'changed', effective: '2027-01-15', summary: ['ownership', 'referrals'] });
    const late = await agreed('3.2');
    expect(await askFor(late, between, both)).toMatchObject({ kind: 'upcoming', effective: '2027-02-01', summary: ['referrals'] });
    expect(await askFor(late, after, both)).toMatchObject({ kind: 'changed', summary: ['referrals'] });
    await agree({ clerkUserId: 'two-3.0', ip: '1', userAgent: 'x' }, '3.3', 'portal', both);
    for (const now of [between, after]) expect(await askFor('two-3.0', now, both)).toBeNull();
  });
});
