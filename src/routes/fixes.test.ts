import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { Object.assign(process.env, { MONGODB_URI: 'mongodb://127.0.0.1:27017/hectyk-test', PORTAL_ENABLED: 'true', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789' }); });

vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  type Req = { header: (n: string) => string | undefined; principal?: { clerkUserId: string; role: string; ownerId?: string; orgRole?: string; teamAdmin?: boolean } };
  type Next = (e?: unknown) => void;
  const pass = (_q: unknown, _s: unknown, next: Next) => next();
  return {
    clerkConfigured: true, authenticate: pass, optionalAuth: pass, ownerOrStaff: pass,
    requireAuth: (req: Req, _s: unknown, next: Next) => {
      const id = req.header('x-test-user');
      if (!id) return next(unauthorized());
      req.principal = { clerkUserId: id, role: req.header('x-test-role') ?? 'client', ownerId: req.header('x-test-owner'), orgRole: req.header('x-test-owner') ? 'member' : 'owner', teamAdmin: req.header('x-test-admin') === '1' };
      next();
    },
    canSeeInvoices: () => true,
    requireRole: (...roles: string[]) => (req: Req, _s: unknown, next: Next) => (roles.includes(req.principal?.role ?? '') ? next() : next(forbidden())),
  };
});
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {}, isOnboarded: async () => false, searchUsers: async () => [], inviteUser: async () => 'sent',
  getUserEmail: async (id: string) => `${id}@example.com`,
  hasPassword: async () => true, passwordMatches: async (_id: string, p: string) => p === 'right-pass',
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
const alice = { 'x-test-user': 'alice' }, bob = { 'x-test-user': 'bob' }, amy = { 'x-test-user': 'amy', 'x-test-owner': 'alice' };

vi.mock('../services/cloudinary.js', () => ({
  cloudinaryConfigured: true, clientFolder: (id: string) => `clients/${id}`,
  cloudinary: { utils: { private_download_url: () => 'https://files.test/x', api_sign_request: () => 'sig' }, api: { resource: async () => ({ bytes: 1000 }) }, uploader: { destroy: async () => ({}) } },
}));
const { Project } = await import('../models/Work.js');
const { Membership, Organization } = await import('../models/Team.js');
const { Meeting, Notification, SupportRequest } = await import('../models/Desk.js');
const { FileAsset } = await import('../models/FileAsset.js');
const { Handover } = await import('../models/Handover.js');
const { Quote } = await import('../models/Quote.js');
const { Invoice, Payment } = await import('../models/Invoice.js');
const { Closure } = await import('../models/Closure.js');
const { ConfirmCode } = await import('../models/ConfirmCode.js');
const { paymentReceipts } = await import('../jobs/paymentReceipts.js');
const { sendCode, spendCode } = await import('../services/confirmCodes.js');
const { meetingReminders } = await import('../jobs/meetingReminders.js');
beforeEach(async () => { await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({}))); });

type Who = Record<string, string>;
const lead = { 'x-test-user': 'lee', 'x-test-owner': 'alice', 'x-test-admin': '1' };
const to = (template: string) => sent.filter((s) => s.template === template).map((s) => s.to).sort();
const joins = (memberId: string, o: object = {}) => Membership.create({ memberId, ownerId: 'alice', email: `${memberId}@example.com`, ...o });
const inDays = (n: number) => new Date(Date.now() + n * 864e5);

describe('where a project can go', () => {
  const make = async (status: string, over: object = {}) => String((await Project.create({ clerkUserId: 'alice', name: 'Coastline', status, ...over } as never) as unknown as { id: string }).id);
  const move = async (id: string, status: string) => (await request(app).patch(`/api/projects/${id}`).set(staff).send({ status })).status;
  const brief = { type: 'Website', goal: 'A booking website' };

  it('never turns work the client is following back into a pitch or request', async () => {
    for (const from of ['onboarding', 'design', 'build', 'review', 'paused', 'launched']) for (const s of ['pitch', 'requested', 'declined']) expect([from, s, await move(await make(from), s)]).toEqual([from, s, 409]);
    expect(await Notification.countDocuments()).toBe(0); expect(sent).toHaveLength(0);
  });
  it('still allows every step of the work, and changing your mind', async () => {
    for (const [from, s, over] of [['requested', 'onboarding', { brief }], ['requested', 'declined', { brief }], ['pitch', 'onboarding'], ['pitch', 'declined'], ['declined', 'pitch'], ['declined', 'requested', { brief }], ['declined', 'onboarding'], ['build', 'design'], ['design', 'launched'], ['paused', 'review'], ['launched', 'build'], ['build', 'build']] as [string, string, object?][])
      expect([from, s, await move(await make(from, over), s)]).toEqual([from, s, 200]);
  });
  it('keeps a pitch private after they pass on it, and shows a request of theirs that was declined', async () => {
    const pitch = await make('declined'), asked = await make('declined', { brief });
    expect((await request(app).get('/api/projects').set(alice)).body.data.map((p: { _id: string }) => p._id)).toEqual([asked]);
    expect((await request(app).get(`/api/projects/${pitch}`).set(alice)).status).toBe(404);
    expect((await request(app).get(`/api/handover/${pitch}`).set(alice)).status).toBe(404);
    expect((await request(app).get(`/api/projects/${pitch}`).set(staff)).status).toBe(200);
  });
  it('sends the launch email with the name the organization uses now', async () => {
    const id = await make('review'); await Handover.create({ clerkUserId: 'alice', projectId: id, liveUrl: 'https://coastline.example' });
    await Organization.create({ accountId: 'alice', ownerPerson: 'alice', name: 'Coastline Retreats' });
    expect(await move(id, 'launched')).toBe(200); expect(to('launched')).toEqual(['alice@example.com']); expect(to('status')).toEqual([]);
  });
});

describe('people who left an organization', () => {
  it('stop getting its support messages; the owner gets them instead', async () => {
    const m = await joins('amy');
    const t = await SupportRequest.create({ ref: 'SUP-1', clerkUserId: 'alice', openedBy: 'amy', email: 'amy@example.com', subject: 'Broken page', message: 'The page is broken' });
    const say = (message: string) => request(app).post(`/api/support/${t.id}/replies`).set(staff).send({ message }).expect(201);
    await say('Looking'); expect(to('support-reply')).toEqual(['amy@example.com']);
    await m.deleteOne(); sent.length = 0; await Notification.deleteMany({});
    await say('Your private detail'); await request(app).post(`/api/support/${t.id}/resolve`).set(staff).expect(200);
    expect(sent.map((s) => s.to)).toEqual(['alice@example.com', 'alice@example.com']);
    expect(await Notification.countDocuments({ clerkUserId: 'amy' })).toBe(0); expect(await Notification.countDocuments({ clerkUserId: 'alice' })).toBe(2);
  });
  it('stop getting its meeting emails and reminders', async () => {
    const m = await joins('amy');
    const id = (await request(app).post('/api/meetings').set(amy).send({ title: 'Kick off' }).expect(201)).body.data._id;
    await m.deleteOne();
    const startsAt = new Date(Date.now() + 23 * 36e5);
    await request(app).post(`/api/meetings/${id}/confirm`).set(staff).send({ startsAt, durationMinutes: 30, timezone: 'America/Jamaica' }).expect(200);
    await Meeting.updateOne({ _id: id }, { $set: { updatedAt: inDays(-1) } }, { timestamps: false });
    await meetingReminders.run(new Date());
    await request(app).post(`/api/meetings/${id}/cancel`).set(staff).expect(200);
    expect(sent.map((s) => [s.template, s.to])).toEqual([['meeting-confirm', 'alice@example.com'], ['meeting-reminder', 'alice@example.com'], ['meeting-cancel', 'alice@example.com']]);
  });
});

it('a meeting that has started can’t be cancelled', async () => {
  const meet = (over: object) => Meeting.create({ clerkUserId: 'alice', email: 'alice@example.com', title: 'Review', status: 'confirmed', durationMinutes: 30, ...over });
  const past = await meet({ startsAt: inDays(-1) });
  for (const who of [alice, staff]) expect((await request(app).post(`/api/meetings/${past.id}/cancel`).set(who)).status).toBe(409);
  expect(sent).toHaveLength(0); expect((await Meeting.findById(past.id))!.status).toBe('confirmed');
  expect((await request(app).post(`/api/meetings/${past.id}/cancel`).set(bob)).status).toBe(404); // not theirs: nothing given away
  const next = await meet({ startsAt: inDays(1) }), asked = await meet({ status: 'requested' });
  for (const m of [next, asked]) expect((await request(app).post(`/api/meetings/${m.id}/cancel`).set(alice)).status).toBe(200);
});

describe('who can delete a file', () => {
  const file = (name: string, uploadedBy: string, over: object = {}) => FileAsset.create({ clerkUserId: 'alice', uploadedBy, name, publicId: `clients/alice/${name}`, resourceType: 'raw', bytes: 1, ...over });
  const can = async (who: Who) => (await request(app).get('/api/files').set(who).expect(200)).body.data.filter((f: { canDelete: boolean }) => f.canDelete).map((f: { name: string }) => f.name).sort();
  it('the list says what the server then allows', async () => {
    await joins('amy'); await joins('lee', { role: 'admin' });
    await file('ours', 'staff_1'); await file('amys', 'amy'); await file('left', 'zoe', { fromClient: true }); const mine = await file('mine', 'alice');
    expect(await can(alice)).toEqual(['amys', 'left', 'mine']); expect(await can(lead)).toEqual(['amys', 'left', 'mine']); expect(await can(amy)).toEqual(['amys']); expect(await can(staff)).toHaveLength(4);
    for (const who of [alice, lead, amy]) for (const f of (await request(app).get('/api/files').set(who)).body.data.filter((x: { canDelete: boolean }) => !x.canDelete)) expect((await request(app).delete(`/api/files/${f._id}`).set(who)).status).toBe(403);
    const amys = (await FileAsset.findOne({ name: 'amys' }))!;
    expect((await request(app).delete(`/api/files/${amys.id}`).set(alice)).status).toBe(204); expect((await request(app).delete(`/api/files/${mine.id}`).set(lead)).status).toBe(204);
    expect((await request(app).get('/api/files').set(bob)).body.data).toEqual([]);
  });
  it('remembers that a client added it', async () => {
    await request(app).post('/api/files').set(alice).send({ publicId: 'clients/alice/new', resourceType: 'raw', name: 'new.pdf' }).expect(201);
    expect((await FileAsset.findOne({ name: 'new.pdf' }))!.fromClient).toBe(true);
  });
});

describe('proposals', () => {
  const line = (billing: string) => ({ kind: 'custom', id: 'c1', name: 'Hosting', unit: 'item', billing, unitPrice: 5000, qty: 1, lineTotal: 5000 });
  const quote = (over: object) => Quote.create({ number: `Q-${Math.random()}`, tierId: 'starter', lines: [line('monthly')], oneTimeTotal: 0, monthlyTotal: 5000, catalogVersion: 1, contact: { name: 'Alice', email: 'alice@example.com' }, clientId: 'alice', ...over } as never) as unknown as Promise<{ id: string }>;
  it('one with only monthly work becomes a project and a paused plan, without an invoice', async () => {
    const q = await quote({ status: 'accepted' });
    const r = (await request(app).post(`/api/quotes/${q.id}/convert`).set(staff).send({ projectName: 'Hosting' }).expect(201)).body.data;
    expect(r).toMatchObject({ invoiceId: null }); expect(r.projectId && r.retainerId).toBeTruthy();
    expect((await Quote.findById(q.id))!.status).toBe('converted');
    expect((await request(app).post(`/api/quotes/${q.id}/convert`).set(staff).send({ projectName: 'Hosting' })).status).toBe(409);
  });
  it('one marked as sent by hand can be opened by the client', async () => {
    const id = (await request(app).post('/api/quotes/staff').set(staff).send({ title: 'Site', clientId: 'alice', contact: { name: 'Alice', email: 'alice@example.com' }, tierId: 'starter', items: [], customLines: [] }).expect(201)).body.data._id;
    const seen = async () => (await request(app).get('/api/agreements').set(alice).expect(200)).body.data.proposals as { canAnswer: boolean }[];
    expect(await seen()).toEqual([]);
    await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'proposed' }).expect(200);
    expect(await seen()).toHaveLength(1); expect((await seen())[0]!.canAnswer).toBe(false); // by hand: they answer by hand too
    expect((await request(app).patch(`/api/quotes/${id}/versions/1`).set(staff).send({ notes: 'x' })).status).toBe(409); // what they saw stays as it was
  });
});

describe('a payment marked by mistake', () => {
  const issued = async () => String((await Invoice.create({ number: `HX-${Math.random()}`, clerkUserId: 'alice', clientName: 'Alice', clientEmail: 'alice@example.com', currency: 'JMD', lineItems: [{ description: 'Site', quantity: 1, unitAmount: 100 }], total: 100, status: 'issued', issuedAt: new Date(), dueDate: inDays(5) }))._id);
  const act = (id: string, what: string, who: Who = staff) => request(app).post(`/api/invoices/${id}/${what}`).set(who);
  const over = (id: string) => Invoice.updateOne({ _id: id }, { $set: { receiptDue: new Date(Date.now() - 1), paidAt: new Date(Date.now() - 11 * 60_000) } });
  it('can be undone for ten minutes, and the client never hears of it', async () => {
    const id = await issued(); await act(id, 'mark-paid').expect(200);
    await paymentReceipts.run(new Date()); expect(sent).toHaveLength(0);
    expect((await act(id, 'undo-paid', { ...staff, 'x-test-role': 'team' })).status).toBe(403); expect((await act(id, 'undo-paid', alice)).status).toBe(403);
    expect((await act(id, 'undo-paid')).body.data).toMatchObject({ status: 'issued' });
    const inv = (await Invoice.findById(id))!; expect([inv.status, inv.paidAt, inv.receiptDue]).toEqual(['issued', undefined, undefined]);
    expect(await Payment.countDocuments()).toBe(0); expect((await act(id, 'undo-paid')).status).toBe(409);
    await paymentReceipts.run(inDays(1)); expect(sent).toHaveLength(0); expect(await Notification.countDocuments()).toBe(0);
    await act(id, 'mark-paid').expect(200); await over(id); await paymentReceipts.run(new Date()); expect(to('paid')).toEqual(['alice@example.com']); // the right one, later
  });
  it('sends one receipt when the time is up, and then can’t be undone', async () => {
    const id = await issued(); await act(id, 'mark-paid').expect(200); await over(id);
    expect((await act(id, 'undo-paid')).status).toBe(409);
    await Promise.all([1, 2, 3].map(() => paymentReceipts.run(new Date())));
    expect(to('paid')).toEqual(['alice@example.com']); expect(await Notification.countDocuments({ clerkUserId: 'alice' })).toBe(1);
    await act(id, 'refund').expect(200); expect(to('refund')).toHaveLength(1);
  });
  it('sends the receipt before a refund that comes first', async () => {
    const id = await issued(); await act(id, 'mark-paid').expect(200); await over(id);
    await act(id, 'refund').expect(200); await paymentReceipts.run(new Date());
    expect(sent.map((s) => s.template)).toEqual(['paid', 'refund']);
  });
  it('always leaves a paid invoice with its payment, whatever happens at once', async () => {
    for (let i = 0; i < 12; i++) {
      const id = await issued(); await act(id, 'mark-paid').expect(200);
      await Promise.all([act(id, 'undo-paid'), act(id, 'mark-paid'), act(id, 'undo-paid')]);
      const paid = (await Invoice.findById(id))!.status === 'paid';
      expect(paid ? await Payment.countDocuments({ invoiceId: id }) : 1).toBe(1);
    }
  });
});

describe('a code by email', () => {
  const code = () => sent.filter((s) => s.template === 'verify').at(-1)!.subject.slice(0, 6);
  const other = (c: string) => (c === '000000' ? '000001' : '000000');
  const ask = (who: Who = alice) => request(app).post('/api/me/closure/code').set(who);
  const close = (c?: string, password = 'right-pass', who: Who = alice) => request(app).post('/api/me/closure').set(who).send({ password, ...(c ? { code: c } : {}) });
  const err = async (r: PromiseLike<{ body: { error?: { code: string } } }>) => (await r).body.error?.code;
  it('is needed to delete an account, as well as the password', async () => {
    expect(await err(close())).toBe('code_required');
    expect((await ask().expect(201)).body.data.sentTo).toBe('a•••@example.com');
    const c = code(); expect(c).toMatch(/^\d{6}$/);
    expect(await err(close(c, 'wrong'))).toBe('wrong_password'); expect(await err(close(other(c)))).toBe('wrong_code');
    await ask(bob).expect(201); const bobs = code(); expect(bobs === c ? 'wrong_code' : await err(close(bobs))).toBe('wrong_code'); // somebody else's
    expect((await close(`${c.slice(0, 3)} ${c.slice(3)}`)).status).toBe(201);
    expect(await Closure.countDocuments({ clerkUserId: 'alice' })).toBe(1); expect(JSON.stringify(await ConfirmCode.find())).not.toContain(c);
  });
  it('ends after five tries, ten minutes, or a newer one, and works once', async () => {
    const who = { 'x-test-user': 'carl' }; await ask(who).expect(201); const c = code();
    await Promise.all([1, 2, 3, 4, 5, 6, 7].map(() => spendCode('carl', 'close', other(c)).catch(() => {})));
    await expect(spendCode('carl', 'close', c)).rejects.toMatchObject({ code: 'code_expired' });
    await sendCode('carl', 'close'); const first = code(); await sendCode('carl', 'close'); const second = code();
    await expect(spendCode('carl', 'close', first === second ? other(second) : first)).rejects.toMatchObject({ code: 'wrong_code' });
    await expect(spendCode('carl', 'transfer:x:y', second)).rejects.toMatchObject({ code: 'code_expired' }); // for something else
    const both = await Promise.allSettled([spendCode('carl', 'close', second), spendCode('carl', 'close', second)]); expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await sendCode('carl', 'close'); await ConfirmCode.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1) } });
    await expect(spendCode('carl', 'close', code())).rejects.toMatchObject({ code: 'code_expired' });
  });
  it('changes nothing when the email can’t be sent', async () => {
    resendDown = true; const r = await ask({ 'x-test-user': 'dee' }); expect([r.status, r.body.error.code]).toEqual([503, 'email_failed']); expect(await ConfirmCode.countDocuments()).toBe(0);
  });
  it('is needed to hand over an organization, for that person only', async () => {
    await joins('amy'); await joins('lee', { role: 'admin' }); const move = (body: object, who: Who = alice) => request(app).post('/api/team/transfer').set(who).send(body);
    const codeFor = (memberId: string, who: Who = alice) => request(app).post('/api/team/transfer/code').set(who).send({ memberId });
    expect((await codeFor('amy', lead)).status).toBe(403); expect((await codeFor('zoe')).status).toBe(404); expect(await err(move({ memberId: 'amy' }))).toBe('code_required');
    await codeFor('amy').expect(201); const c = code(); expect(await err(move({ memberId: 'lee', code: c }))).toBe('code_expired');
    expect((await move({ memberId: 'amy', code: c })).status).toBe(200);
  });
});
