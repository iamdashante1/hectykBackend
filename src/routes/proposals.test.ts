import legalJson from '../catalog/legal.json' with { type: 'json' };
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Same stand-in for Clerk as the other route tests: the principal comes from headers, read only via requireAuth.
vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  return {
    clerkConfigured: true,
    authenticate: (_q: unknown, _s: unknown, next: () => void) => next(),
    optionalAuth: (_q: unknown, _s: unknown, next: () => void) => next(),
    requireAuth: (req: any, _s: unknown, next: (e?: unknown) => void) => {
      const id = req.header('x-test-user');
      if (!id) return next(unauthorized());
      req.principal = { clerkUserId: id, role: req.header('x-test-role') ?? 'client' };
      next();
    },
    ownerOrStaff: (_q: unknown, _s: unknown, next: () => void) => next(),
    requireRole: (...roles: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) =>
      roles.includes(req.principal?.role) ? next() : next(forbidden()),
  };
});
vi.mock('@clerk/express', async (orig) => ({ ...(await orig<object>()), getAuth: (req: any) => ({ userId: req.header('x-test-user') ?? null }) }));
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {}, isOnboarded: async () => false, getUserEmail: async () => 'alice@example.com',
  describeUsers: async () => ({}), searchUsers: async () => [], inviteUser: async () => 'sent',
}));

let mongod: MongoMemoryServer;
let app: import('express').Express;
let Quote: typeof import('../models/Quote.js').Quote;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  Object.assign(process.env, { PORTAL_ENABLED: 'false', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  ({ Quote } = await import('../models/Quote.js'));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const alice = { 'x-test-user': 'user_alice' };
const base = {
  title: 'Coastline Retreats website', clientId: 'user_alice', contact: { name: 'Alice Ames', email: 'alice@example.com' },
  tierId: 'starter', items: [{ id: 'page', qty: 2 }], customLines: [{ name: 'Booking engine integration', unitPrice: 20000, qty: 1 }],
};
const create = (extra: object = {}) => request(app).post('/api/quotes/staff').set(staff).send({ ...base, ...extra });
const send = (id: string) => request(app).post(`/api/quotes/${id}/send`).set(staff);
const pathOf = (url: string) => new URL(url).pathname;
const accept = (path: string, form: Record<string, string> = { typedName: 'Alice Ames', agree: 'yes', terms: legalJson.version }) => request(app).post(path).type('form').send(form);

describe('proposal builder', () => {
  it('is staff only', async () => {
    expect((await request(app).post('/api/quotes/staff').set(alice).send(base)).status).toBe(403);
    expect((await request(app).post('/api/quotes/staff').send(base)).status).toBe(401);
  });

  it('prices on the server: catalogue lines, custom lines and a discount', async () => {
    const r = await create({ discount: 5000, customLines: [...base.customLines, { name: 'Hosting', unitPrice: 4000, qty: 1, billing: 'monthly' }] });
    expect(r.status).toBe(201);
    const q = r.body.data;
    // starter 30,000 + 2 pages × 1,500 + custom 20,000 − 5,000
    expect(q.oneTimeTotal).toBe(48000);
    expect(q.monthlyTotal).toBe(4000);
    expect(q.versions).toHaveLength(1);
    expect(q.versions[0].sentAt).toBeUndefined();
    expect(q.lines.map((l: { kind: string }) => l.kind)).toEqual(['tier', 'addon', 'custom', 'custom']);
    expect(q.viewTokenHash).toBeUndefined();
  });

  it('refuses bad selections and a discount above the total', async () => {
    expect((await create({ items: [{ id: 'nope', qty: 1 }] })).status).toBe(422);
    const big = await create({ discount: 10_000_000 });
    expect(big.status).toBe(422); expect(big.body.error.code).toBe('discount_too_large');
  });

  it('edits a draft, freezes it on send, and makes the next version for changes', async () => {
    const id = (await create()).body.data._id;
    const edit = await request(app).patch(`/api/quotes/${id}/versions/1`).set(staff).send({ discount: 1000, notes: 'Includes two rounds of revisions.' });
    expect(edit.status).toBe(200);
    expect(edit.body.data.oneTimeTotal).toBe(52000);
    expect((await request(app).post(`/api/quotes/${id}/versions`).set(staff).send({})).body.error.code).toBe('draft_exists');

    const s = await send(id);
    expect(s.status).toBe(200);
    expect(s.body.data.quote.status).toBe('proposed');
    expect(s.body.data.viewUrl).toMatch(/^https:\/\/api\.example\.com\/api\/proposal\/[A-Za-z0-9_-]{43}$/);
    expect((await request(app).patch(`/api/quotes/${id}/versions/1`).set(staff).send({ discount: 0 })).body.error.code).toBe('version_sent');
    expect((await send(id)).body.error.code).toBe('version_sent');

    const v2 = await request(app).post(`/api/quotes/${id}/versions`).set(staff).send({ customLines: [] });
    expect(v2.status).toBe(201);
    expect(v2.body.data.currentVersion).toBe(2);
    expect(v2.body.data.oneTimeTotal).toBe(32000); // 30,000 + 3,000 − 1,000
    expect(v2.body.data.versions[0].oneTimeTotal).toBe(52000); // v1 untouched
    expect(v2.body.data.versions[0].notes).toBe('Includes two rounds of revisions.');
  });

  it('the client reviews and accepts the sent version; the link then shows it accepted', async () => {
    const id = (await create()).body.data._id;
    const path = pathOf((await send(id)).body.data.viewUrl);
    const page = await request(app).get(path);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Coastline Retreats website');
    expect(page.text).toContain('$53,000');
    // Staff start a v2 draft after sending: the client still sees and accepts v1.
    await request(app).post(`/api/quotes/${id}/versions`).set(staff).send({ discount: 3000 });
    expect((await accept(path, { typedName: 'Alice Ames' })).status).toBe(422);
    const r = await accept(path);
    expect(r.status).toBe(200);
    expect(r.text).toContain('Accepted. Thank you.');
    const q = (await Quote.findById(id))!;
    expect(q.status).toBe('accepted');
    expect(q.acceptedVersion).toBe(1);
    expect(q.currentVersion).toBe(1);
    expect(q.oneTimeTotal).toBe(53000);
    expect(q.acceptance?.name).toBe('Alice Ames');
    expect((await accept(path)).text).toContain('Already accepted');
    const trail = (await request(app).get(`/api/staff/audit?entityId=${id}`).set(staff)).body.data as { action: string; actorId: string }[];
    expect(trail.find((a) => a.action === 'quote.accept')?.actorId).toBe('client:alice@example.com');
  });

  it('a new send replaces the link', async () => {
    const id = (await create()).body.data._id;
    const first = pathOf((await send(id)).body.data.viewUrl);
    await request(app).post(`/api/quotes/${id}/versions`).set(staff).send({ discount: 2000 });
    const second = pathOf((await send(id)).body.data.viewUrl);
    expect((await request(app).get(first)).status).toBe(404);
    const page = await request(app).get(second);
    expect(page.text).toContain('version 2');
  });

  it('refuses an expired proposal', async () => {
    const id = (await create({ validUntil: new Date(Date.now() + 86_400_000).toISOString() })).body.data._id;
    const path = pathOf((await send(id)).body.data.viewUrl);
    await Quote.updateOne({ _id: id }, { $set: { 'versions.0.validUntil': new Date(Date.now() - 2 * 86_400_000) } });
    expect((await request(app).get(path)).text).toContain('was valid until');
    expect((await accept(path)).status).toBe(409);
  });

  it('PDF: staff get a 5-minute link; the client gets it from their page; tampering fails', async () => {
    const id = (await create()).body.data._id;
    const link = await request(app).get(`/api/quotes/${id}/versions/1/pdf-link`).set(staff);
    expect(link.status).toBe(200);
    const u = new URL(link.body.data.url);
    const pdf = await request(app).get(`${u.pathname}${u.search}`).buffer(true);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect((await request(app).get(`${u.pathname}${u.search.replace(/sig=[^&]+/, 'sig=forged')}`)).status).toBe(404);
    expect((await request(app).get(`/api/quotes/${id}/versions/1/pdf-link`).set(alice)).status).toBe(403);
    const path = pathOf((await send(id)).body.data.viewUrl);
    const client = await request(app).get(`${path}/pdf`).buffer(true);
    expect(client.headers['content-type']).toBe('application/pdf');
  });

  it('names the Terms, and records the version the client was shown', async () => {
    const id = (await create()).body.data._id;
    const path = pathOf((await send(id)).body.data.viewUrl);
    const page = (await request(app).get(path)).text;
    expect(page).toMatch(/and the <a href="[^"]+\/legal\/terms" target="_blank"[^>]*>Terms &amp; Conditions<\/a> \(version/);
    expect(page).toContain(`name="terms" value="${legalJson.version}"`);
    // Opened before the Terms changed, or before the page named them: nothing is accepted until they've seen the new ones.
    for (const form of [{ typedName: 'Alice Ames', agree: 'yes', terms: '1.0' }, { typedName: 'Alice Ames', agree: 'yes' }]) {
      const r = await accept(path, form as Record<string, string>);
      expect(r.status).toBe(409); expect(r.text).toContain('Our Terms have changed'); expect(r.text).toContain(`href="${path}"`);
    }
    expect((await Quote.findById(id))!.status).toBe('proposed');
    expect((await accept(path)).status).toBe(200);
    expect((await Quote.findById(id))!.acceptance?.termsVersion).toBe(legalJson.version);
  });

  it('converts the accepted version: custom lines and the discount reach the invoices', async () => {
    const id = (await create({ discount: 31000 })).body.data._id; // more than the tier line: spills onto the next line
    const path = pathOf((await send(id)).body.data.viewUrl);
    await accept(path);
    const r = await request(app).post(`/api/quotes/${id}/convert`).set(staff).send({ projectName: 'Coastline site' });
    expect(r.status).toBe(201);
    const inv = (await request(app).get(`/api/invoices/${r.body.data.invoiceId}`).set(staff)).body.data;
    // 30,000 + 3,000 + 20,000 − 31,000 = 22,000, in the three payments the website and the Terms promise.
    expect(inv).toMatchObject({ clerkUserId: 'user_alice', stage: 'deposit', status: 'draft', total: 1100 * 100 });
    expect(inv.lineItems[0].description).toMatch(/^Deposit: 5% of \$22,000 for Coastline site \(proposal /);
    const { Invoice } = await import('../models/Invoice.js');
    const all = await Invoice.find({ quoteId: id }).sort({ number: 1 });
    expect(all.map((i) => [i.stage, i.total, i.status, !!i.dueDate])).toEqual([['deposit', 110000, 'draft', true], ['design', 220000, 'draft', false], ['final', 1870000, 'draft', false]]);
    expect(r.body.data.invoiceIds).toEqual(all.map((i) => i.id));
    // A later payment gets its due date on the day it's sent.
    const sent = (await request(app).post(`/api/invoices/${all[1]!.id}/issue`).set(staff).expect(200)).body.data;
    expect(new Date(sent.dueDate).getTime()).toBeGreaterThan(Date.now() + 13 * 864e5);
  });

  it('marking accepted by hand records the version that was sent', async () => {
    const id = (await create()).body.data._id;
    await send(id);
    await request(app).post(`/api/quotes/${id}/versions`).set(staff).send({ discount: 1000 });
    const r = await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'accepted' });
    expect(r.status).toBe(200);
    expect(r.body.data.acceptedVersion).toBe(1);
    expect(r.body.data.oneTimeTotal).toBe(53000);
  });

  it('old quotes without versions work: version 1 is their own lines', async () => {
    const made = await request(app).post('/api/quotes').send({ tierId: 'starter', items: [{ id: 'page', qty: 1 }], name: 'Bob', email: 'bob@example.com', consent: true });
    const id = made.body.data.id;
    expect((await request(app).get(`/api/quotes/${id}/versions/1/pdf-link`).set(staff)).status).toBe(200);
    const s = await send(id);
    expect(s.status).toBe(200);
    expect(s.body.data.quote.versions).toHaveLength(1);
    const v2 = await request(app).post(`/api/quotes/${id}/versions`).set(staff).send({ discount: 500 });
    expect(v2.body.data.versions[1].items).toEqual([{ id: 'page', qty: 1 }]);
    expect(v2.body.data.oneTimeTotal).toBe(31000);
  });
});

describe('proposals that change course', () => {
  const later = () => new Date(Date.now() + 5 * 86_400_000).toISOString();

  it('is still open earlier on its last day', async () => {
    const id = (await create({ validUntil: later() })).body.data._id;
    const path = pathOf((await send(id)).body.data.viewUrl);
    const { startOfDay } = await import('../lib/dates.js');
    await Quote.updateOne({ _id: id }, { $set: { 'versions.0.validUntil': startOfDay(new Date()) } });
    expect((await accept(path)).status).toBe(200);
  });

  it('a declined proposal can be revised and sent, and the old yes doesn’t count', async () => {
    const id = (await create()).body.data._id;
    await accept(pathOf((await send(id)).body.data.viewUrl));
    await request(app).patch(`/api/quotes/${id}/status`).set(staff).send({ status: 'declined' }).expect(200);
    await request(app).post(`/api/quotes/${id}/versions`).set(staff).send({ discount: 1000 }).expect(201);
    const s = await send(id);
    expect(s.status).toBe(200);
    expect(s.body.data.quote.acceptedVersion).toBeUndefined();
    const page = await request(app).get(pathOf(s.body.data.viewUrl));
    expect(page.text).toContain('version 2');
    expect(page.text).toContain('Accept this proposal');
  });

  it('keeps the client’s Momentum module when staff edit the quote', async () => {
    const made = await request(app).post('/api/quotes').send({ tierId: 'growth', growthModule: 'bookings', items: [{ id: 'booking', qty: 1 }], name: 'Bea', email: 'bea@example.com', consent: true });
    expect(made.body.data.oneTimeTotal).toBe(55000);
    const v = await request(app).patch(`/api/quotes/${made.body.data.id}/versions/1`).set(staff).send({ notes: 'Hello' });
    expect(v.body.data.oneTimeTotal).toBe(55000);
  });

  it('refuses to send a proposal with nothing in it', async () => {
    const q = await Quote.create({ number: 'Q-EMPTY', tierId: 'custom', lines: [], oneTimeTotal: 0, monthlyTotal: 0, catalogVersion: 1, contact: { name: 'Cy', email: 'cy@example.com' } });
    expect((await send(q.id)).body.error.code).toBe('empty_proposal');
  });
});

describe('converting safely', () => {
  const accepted = async (extra: object = {}) => {
    const id = (await create(extra)).body.data._id;
    await accept(pathOf((await send(id)).body.data.viewUrl));
    return id as string;
  };
  const convert = (id: string) => request(app).post(`/api/quotes/${id}/convert`).set(staff).send({ projectName: 'Site' });

  it('starts the project without an invoice when a discount covers everything', async () => {
    const id = await accepted({ discount: 53000 });
    expect((await convert(id)).body.data).toMatchObject({ invoiceId: null });
    expect((await Quote.findById(id))!.status).toBe('converted');
  });

  it('says the three payments before they accept, adding up to the total', async () => {
    const { paymentStages } = await import('../catalog/index.js');
    for (const n of [1, 9, 33, 15001, 22999, 130000]) expect(paymentStages(n).reduce((s, p) => s + p.amount, 0)).toBe(n);
    expect(paymentStages(0)).toEqual([]);
    const id = (await create({ discount: 31000 })).body.data._id;
    const path = pathOf((await send(id)).body.data.viewUrl);
    expect((await request(app).get(path)).text).toContain('Deposit $1,100 to begin, design payment $2,200 once you approve the design and final payment $18,700 before launch.');
    const { clientQuote } = await import('../services/agreements.js');
    expect(clientQuote((await Quote.findById(id))!, true).version!.payments.map((p) => p.amount)).toEqual([1100, 2200, 18700]);
  });

  it('takes everything back when a later step fails, and then works', async () => {
    const id = await accepted();
    const { Invoice } = await import('../models/Invoice.js');
    const { DeliveryItem, Project } = await import('../models/Work.js');
    const before = [await Invoice.countDocuments(), await Project.countDocuments()];
    const broken = vi.spyOn(DeliveryItem, 'insertMany').mockRejectedValueOnce(new Error('database went away') as never);
    expect((await convert(id)).status).toBe(500);
    broken.mockRestore();
    expect((await Quote.findById(id))!.status).toBe('accepted');
    expect([await Invoice.countDocuments(), await Project.countDocuments()]).toEqual(before);
    expect((await convert(id)).status).toBe(201);
    expect((await convert(id)).status).toBe(409);
  });
});

describe('who maintains the finished work', () => {
  const page = async (id: string) => { const url = pathOf((await send(id)).body.data.viewUrl); return { url, html: (await request(app).get(url)).text }; };
  it('is on the page they accept, stays with later versions, and reaches the project', async () => {
    const id = (await create({ upkeep: 'hectyk' })).body.data._id;
    expect((await page(id)).html).toContain('60 days to remove or replace');
    // Left out of an edit, it is kept; changed, only the new version changes.
    expect((await request(app).post(`/api/quotes/${id}/versions`).set(staff).send({ notes: 'x' })).body.data.versions[1].upkeep).toBe('hectyk');
    const q = (await request(app).patch(`/api/quotes/${id}/versions/2`).set(staff).send({ upkeep: 'client' })).body.data;
    expect([q.upkeep, q.versions[0].upkeep, q.versions[1].upkeep]).toEqual(['client', 'hectyk', 'client']);
    const { url, html } = await page(id);
    expect(html).toContain('permanently'); expect(html).not.toContain('60 days');
    expect((await request(app).get(`${url}/pdf`)).status).toBe(200);
    const { clientQuote } = await import('../services/agreements.js');
    expect(clientQuote((await Quote.findById(id))!, true).version!.upkeep).toBe('client'); // what the portal shows
    await accept(url);
    // They had asked for a care plan before agreeing to look after it themselves: no plan is set up.
    await Quote.updateOne({ _id: id }, { $set: { carePlanId: 'grow' } });
    const r = await request(app).post(`/api/quotes/${id}/convert`).set(staff).send({ projectName: 'Site' });
    expect(r.status).toBe(201); expect(r.body.data.retainerId).toBeNull();
    const { Project } = await import('../models/Work.js');
    expect((await Project.findById(r.body.data.projectId))!.upkeep).toBe('client');
  });
  it('says nothing on a proposal that never settled it, and refuses anything else', async () => {
    const id = (await create()).body.data._id;
    expect((await page(id)).html).not.toContain('Maintained by');
    expect((await create({ upkeep: 'nobody' })).status).toBeGreaterThanOrEqual(400);
  });
  it('gives the same number of days as the Terms', async () => {
    const { UPKEEP } = await import('../services/proposals.js');
    const texts = (await import('../catalog/legalTexts.json', { with: { type: 'json' } })).default as Record<string, unknown>;
    const days = /you have (\d+) days/.exec(UPKEEP.hectyk.words)![1];
    expect(JSON.stringify(texts[legalJson.version])).toContain(`you have ${days} days from the date they end to remove or replace the Hectyk Materials`);
  });
});
