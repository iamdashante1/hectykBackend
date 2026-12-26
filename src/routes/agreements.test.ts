import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  type Req = { header: (n: string) => string | undefined; principal?: { clerkUserId: string; role: string; ownerId?: string; orgRole?: string; teamAdmin?: boolean; projectIds?: string[]; canBill?: boolean } };
  type Next = (e?: unknown) => void;
  const pass = (_q: unknown, _s: unknown, next: Next) => next();
  return {
    clerkConfigured: true, authenticate: pass, optionalAuth: pass,
    canSeeInvoices: (p: Req['principal']) => p?.orgRole !== 'member' || !!p.canBill,
    ownerOrStaff: (req: Req, _s: unknown, next: Next) => (req.principal?.orgRole !== 'member' || req.principal.canBill ? next() : next(forbidden())),
    requireAuth: (req: Req, _s: unknown, next: Next) => {
      const id = req.header('x-test-user');
      if (!id) return next(unauthorized());
      req.principal = { clerkUserId: id, role: req.header('x-test-role') ?? 'client', ownerId: req.header('x-test-owner'), orgRole: req.header('x-test-owner') ? 'member' : 'owner', teamAdmin: req.header('x-test-admin') === '1', projectIds: req.header('x-test-projects')?.split(','), canBill: req.header('x-test-bill') === '1' };
      next();
    },
    requireRole: (...roles: string[]) => (req: Req, _s: unknown, next: Next) => (roles.includes(req.principal?.role ?? '') ? next() : next(forbidden())),
  };
});
const storage = vi.hoisted(() => {
  Object.assign(process.env, { PORTAL_ENABLED: 'true', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789' }); // read when the first file loads
  return { hash: 'a'.repeat(64) };
});
vi.mock('../services/fileBytes.js', () => ({ hashStoredFile: async () => storage.hash, privateFileUrl: (f: { publicId: string }, _s: number, download?: boolean) => `https://files.example/${f.publicId}${download ? '?download' : ''}` }));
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

const { Quote } = await import('../models/Quote.js');
const { Contract } = await import('../models/Admin.js');
const { FileAsset } = await import('../models/FileAsset.js');
const { Retainer } = await import('../models/Retainer.js');
const { Notification } = await import('../models/Desk.js');
const { OfferHold } = await import('../models/Offer.js');
const { LEGAL } = await import('../services/legal.js');
beforeEach(async () => { storage.hash = 'a'.repeat(64); await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({}))); });

type Who = Record<string, string>;
const bill = { ...amy, 'x-test-bill': '1' };
const contact = { name: 'Alice Ames', email: 'alice@example.com' };
const draft = async (extra: object = {}) => (await request(app).post('/api/quotes/staff').set(staff).send({ title: 'Coastline website', clientId: 'alice', contact, tierId: 'starter', items: [], customLines: [], ...extra }).expect(201)).body.data._id as string;
const send = async (id: string) => new URL((await request(app).post(`/api/quotes/${id}/send`).set(staff).expect(200)).body.data.viewUrl as string).pathname;
const ask = (who: Who = alice) => Quote.create({ number: `Q-${Math.random()}`, tierId: 'starter', lines: [{ kind: 'tier', id: 'starter', name: 'Starter', unit: 'site', billing: 'one-time', unitPrice: 30000, qty: 1, lineTotal: 30000 }], oneTimeTotal: 30000, monthlyTotal: 0, catalogVersion: 1, contact, clerkUserId: 'alice', openedBy: who['x-test-user'] });
const list = async (who: Who = alice) => (await request(app).get('/api/agreements').set(who).expect(200)).body.data as { terms: string; proposals: any[]; contracts: any[] }; // eslint-disable-line @typescript-eslint/no-explicit-any
const yes = { typedName: 'Alice Ames', agree: true, terms: LEGAL.version };
const accept = (id: string, body: object = {}, who: Who = alice) => request(app).post(`/api/agreements/proposals/${id}/accept`).set(who).send({ version: 1, ...yes, ...body });
const sign = (id: string, body: object = {}, who: Who = alice) => request(app).post(`/api/agreements/contracts/${id}/sign`).set(who).send({ typedName: 'Alice Ames', agree: true, ...body });
const contract = async (over: { clientId?: string; projectId?: string; email?: string; send?: boolean } = {}) => {
  const clientId = over.clientId ?? 'alice';
  const f = await FileAsset.create({ clerkUserId: clientId, uploadedBy: 'staff_1', name: 'agreement.pdf', publicId: `c-${new mongoose.Types.ObjectId()}`, resourceType: 'raw', format: 'pdf', bytes: 1000 });
  const c = await Contract.create({ clientId, title: 'Website agreement', fileId: f.id, projectId: over.projectId });
  if (over.send === false) return { id: c.id as string, path: '' };
  const r = await request(app).post(`/api/staff/contracts/${c.id}/send`).set(staff).send({ signerName: 'Alice Ames', signerEmail: over.email ?? 'alice@example.com' }).expect(200);
  return { id: c.id as string, path: new URL(r.body.data.signUrl as string).pathname };
};

describe('what the team hasn’t sent stays with the team', () => {
  it('never shows a client a draft price, note or who wrote it', async () => {
    const q = await ask();
    await request(app).patch(`/api/quotes/${q.id}/versions/1`).set(staff).send({ customLines: [{ name: 'Secret line', unitPrice: 77777, qty: 1 }], notes: 'Internal: push for more' }).expect(200);
    for (const path of ['/api/quotes', `/api/quotes/${q.id}`, '/api/agreements']) {
      const text = JSON.stringify((await request(app).get(path).set(alice).expect(200)).body);
      expect(text).toContain(q.number);
      for (const secret of ['Secret line', '77777', '107777', 'Internal', 'staff_1', 'versions', 'viewToken']) expect(text, `${path} ${secret}`).not.toContain(secret);
    }
    expect(JSON.stringify((await request(app).get(`/api/quotes/${q.id}`).set(staff)).body)).toContain('Secret line'); // staff still get everything
  });

  it('keeps showing the sent version while the next one is written, and nothing about how it was accepted beyond who and when', async () => {
    const id = await draft(); await send(id);
    await request(app).post(`/api/quotes/${id}/versions`).set(staff).send({ customLines: [{ name: 'Secret line', unitPrice: 77777, qty: 1 }] }).expect(201);
    const [p] = (await list()).proposals;
    expect(p).toMatchObject({ state: 'ready', canAnswer: true, version: { n: 1, oneTimeTotal: 30000 } });
    await accept(id).expect(200);
    const text = JSON.stringify(await list());
    for (const secret of ['Secret line', 'userAgent', '"ip"']) expect(text).not.toContain(secret);
  });

  it('lists nothing that is only a draft, void or someone else’s', async () => {
    await draft(); await contract({ send: false });
    const v = await contract(); await request(app).patch(`/api/staff/contracts/${v.id}`).set(staff).send({ status: 'void' }).expect(200);
    await contract({ clientId: 'bob', email: 'bob@example.com' });
    expect(await list()).toMatchObject({ proposals: [], contracts: [] });
    expect((await list(bob)).contracts).toHaveLength(1);
  });
});

describe('a client accepts a proposal in the portal', () => {
  it('once, on the record, the same as by the emailed link', async () => {
    const id = await draft(), path = await send(id);
    expect((await Notification.findOne({ clerkUserId: 'alice' }))!.url).toBe('/portal/agreements');
    const r = await accept(id).expect(200);
    expect(r.body.data).toMatchObject({ state: 'accepted', canAnswer: false, accepted: { name: 'Alice Ames' } });
    const q = (await Quote.findById(id))!;
    expect(q).toMatchObject({ status: 'accepted', acceptedVersion: 1, acceptance: { name: 'Alice Ames', termsVersion: LEGAL.version, by: 'alice' } });
    expect((await accept(id)).body.error.code).toBe('already');
    expect((await request(app).post(path).type('form').send({ typedName: 'Alice Ames', agree: 'yes', terms: LEGAL.version })).text).toContain('Already accepted');
    expect(await Notification.countDocuments({ title: /accepted$/, clerkUserId: { $ne: 'alice' } })).toBe(1);
  });

  it('records one yes when the portal and the link are used at once', async () => {
    const id = await draft(), path = await send(id);
    const [a, b] = await Promise.all([accept(id), request(app).post(path).type('form').send({ typedName: 'By Link', agree: 'yes', terms: LEGAL.version })]);
    expect(b.status).toBe(200);
    expect([a.status === 200, b.text.includes('Accepted. Thank you.')].filter(Boolean)).toHaveLength(1);
    expect((await Quote.findById(id))!.acceptance!.name).toBe(a.status === 200 ? 'Alice Ames' : 'By Link');
  });

  it('refuses a version they weren’t looking at, old Terms, a missing name or tick', async () => {
    const id = await draft(); await send(id);
    await request(app).post(`/api/quotes/${id}/versions`).set(staff).send({ discount: 1000 }).expect(201); await send(id);
    expect((await accept(id)).body.error.code).toBe('changed');
    expect((await accept(id, { version: 2, terms: '0.1' })).body.error.code).toBe('terms_changed');
    await accept(id, { version: 2, typedName: ' ' }).expect(422); await accept(id, { version: 2, agree: false }).expect(422);
    await accept(id, { version: 2 }).expect(200);
    expect((await Quote.findById(id))!.oneTimeTotal).toBe(29000);
  });

  it('refuses one that ran out, was withdrawn or was never sent', async () => {
    const id = await draft(); await accept(id).expect(404);
    await send(id);
    await Quote.updateOne({ _id: id }, { $set: { 'versions.0.validUntil': new Date(Date.now() - 3 * 864e5) } });
    expect((await list()).proposals[0]).toMatchObject({ state: 'expired', canAnswer: false });
    expect((await accept(id)).body.error.code).toBe('expired');
    await Quote.updateOne({ _id: id }, { $set: { status: 'declined' } });
    expect((await accept(id)).body.error.code).toBe('not_open');
    expect((await Quote.findById(id))!.acceptance?.name).toBeUndefined();
  });

  it('refuses a promo already used elsewhere', async () => {
    const id = await draft(); await send(id);
    const hold = await OfferHold.collection.insertOne({ usedAt: new Date(), quoteId: 'another' });
    await Quote.updateOne({ _id: id }, { $set: { 'versions.0.offer': { holdId: String(hold.insertedId), name: 'Launch promo' } } });
    expect((await accept(id)).body.error.code).toBe('offer_used');
    expect((await Quote.findById(id))!.status).toBe('proposed');
  });

  it('is for the owner; people with invoice access can look; the rest see only what they sent', async () => {
    const id = await draft(); await send(id); await ask(amy); await ask(alice);
    expect((await list(bill)).proposals).toHaveLength(3); expect((await list(bill)).proposals.some((p) => p.canAnswer)).toBe(false);
    expect((await list(amy)).proposals).toHaveLength(1);
    for (const who of [bill, { ...boss, 'x-test-bill': '1' }]) await accept(id, {}, who).expect(403);
    await accept(id, {}, amy).expect(404); await accept(id, {}, bob).expect(404); await accept(id, {}, staff).expect(403);
    await request(app).get('/api/agreements').expect(401); await request(app).get('/api/agreements').set(staff).expect(403);
    await request(app).get(`/api/agreements/proposals/${id}/pdf`).set(bob).expect(404); await request(app).get(`/api/agreements/proposals/${id}/pdf`).set(amy).expect(404);
    const url = new URL((await request(app).get(`/api/agreements/proposals/${id}/pdf`).set(bill).expect(200)).body.data.url as string);
    const pdf = await request(app).get(url.pathname + url.search).expect(200);
    expect(pdf.headers['content-type']).toContain('pdf'); expect(pdf.headers['content-disposition']).toContain('attachment');
  });
});

describe('a client signs a contract in the portal', () => {
  it('once, with the same evidence, and can open it afterwards', async () => {
    const { id, path } = await contract();
    expect((await Notification.findOne({ clerkUserId: 'alice' }))).toMatchObject({ title: '“Website agreement” is ready to sign', url: '/portal/agreements' });
    expect((await list()).contracts[0]).toMatchObject({ state: 'ready', canAnswer: true });
    expect((await sign(id).expect(200)).body.data).toMatchObject({ state: 'signed', signedName: 'Alice Ames' });
    const c = (await Contract.findById(id))!;
    expect(c).toMatchObject({ status: 'signed', signature: { typedName: 'Alice Ames', documentHash: 'a'.repeat(64), by: 'alice' } });
    expect(sent.filter((m) => m.template === 'contract-signed')).toHaveLength(1);
    expect((await sign(id)).body.error.code).toBe('already');
    await request(app).get(path).expect(404); // the emailed link is used up
    expect((await request(app).get(`/api/agreements/contracts/${id}/file`).set(alice).expect(200)).body.data.url).toMatch(/^https:\/\/files\.example\/.*download$/);
  });

  it('refuses a file changed after it was sent, a link that ran out, and paper contracts', async () => {
    const { id } = await contract(); storage.hash = 'b'.repeat(64);
    expect((await sign(id)).body.error.code).toBe('document_changed');
    storage.hash = 'a'.repeat(64);
    await Contract.updateOne({ _id: id }, { $set: { signTokenExpiresAt: new Date(Date.now() - 1000) } });
    expect((await list()).contracts[0]).toMatchObject({ state: 'expired', canAnswer: false });
    expect((await sign(id)).body.error.code).toBe('expired');
    expect((await Contract.findById(id))!.status).toBe('sent');
    const paper = await Contract.create({ clientId: 'alice', title: 'On paper', status: 'sent', sentAt: new Date() });
    expect((await list()).contracts.find((c) => c.title === 'On paper')).toMatchObject({ state: 'sent', canAnswer: false, hasFile: false });
    expect((await sign(paper.id as string)).body.error.code).toBe('not_open');
  });

  it('is only for the owner, and only when it was addressed to them', async () => {
    const { id } = await contract(), other = await contract({ email: 'partner@example.com' });
    expect((await list()).contracts.find((c) => c._id === other.id)).toMatchObject({ state: 'ready', canAnswer: false, signerEmail: 'partner@example.com' });
    expect((await sign(other.id)).body.error.code).toBe('other_signer');
    await sign(id, {}, bill).expect(403); await sign(id, {}, amy).expect(404); await sign(id, {}, bob).expect(404);
    await sign(id, { agree: false }).expect(422);
  });

  it('keeps other projects’ papers from someone limited to one', async () => {
    const mine = 'a'.repeat(24), theirs = 'b'.repeat(24);
    const a = await contract({ projectId: mine }), b = await contract({ projectId: theirs }); await contract();
    const who = { ...bill, 'x-test-projects': mine };
    expect((await list(who)).contracts.map((c) => c._id)).toEqual([a.id]);
    await request(app).get(`/api/agreements/contracts/${b.id}/file`).set(who).expect(404);
  });
});

describe('monthly plans', () => {
  it('shows the plan that bills them, without our side of it', async () => {
    const base = { clientId: 'alice', clientName: 'Alice', clientEmail: 'alice@example.com', lines: [{ description: 'Care plan', quantity: 1, unitAmount: 500000 }], dayOfMonth: 1 };
    await Retainer.create({ ...base, title: 'Care', status: 'active', nextRunAt: new Date() });
    await Retainer.create({ ...base, title: 'Not switched on' }); await Retainer.create({ ...base, title: 'Over', status: 'ended' }); await Retainer.create({ ...base, title: 'Held', lastPeriod: '2026-11' });
    await Retainer.create({ ...base, clientId: 'bob', title: 'Bob’s', status: 'active' });
    const r = (await request(app).get('/api/invoices/plans').set(alice).expect(200)).body.data as Record<string, unknown>[];
    expect(r.map((p) => p.title).sort()).toEqual(['Care', 'Held']);
    expect(Object.keys(r.find((p) => p.title === 'Care')!).sort()).toEqual(['_id', 'currency', 'lines', 'monthlyTotal', 'nextInvoiceAt', 'status', 'title']);
    await request(app).get('/api/invoices/plans').set(amy).expect(403);
  });
});
