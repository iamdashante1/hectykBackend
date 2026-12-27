import legalJson from '../catalog/legal.json' with { type: 'json' };
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => Object.assign(process.env, { PORTAL_ENABLED: 'true', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789', TRUST_PROXY: '1' }));
// Like the real middleware: a Membership row makes someone a team member.
vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  const { Membership } = await import('../models/Team.js');
  const principal = async (req: any) => {
    const id = req.header('x-test-user');
    if (!id) return undefined;
    const p: any = { clerkUserId: id, role: req.header('x-test-role') ?? 'client' };
    if (p.role !== 'client') return p;
    const m = await Membership.findOne({ memberId: id }).lean();
    return m ? { ...p, ownerId: m.ownerId, orgRole: 'member', canBill: !!m.canBill } : { ...p, orgRole: 'owner' };
  };
  const canSeeInvoices = (p: any) => p?.orgRole !== 'member' || !!p.canBill;
  return {
    clerkConfigured: true, canSeeInvoices,
    authenticate: (_q: unknown, _s: unknown, next: () => void) => next(),
    optionalAuth: async (req: any, _s: unknown, next: () => void) => { req.principal = await principal(req); next(); },
    requireAuth: async (req: any, _s: unknown, next: (e?: unknown) => void) => { req.principal = await principal(req); next(req.principal ? undefined : unauthorized()); },
    ownerOrStaff: (req: any, _s: unknown, next: (e?: unknown) => void) => next(canSeeInvoices(req.principal) ? undefined : forbidden()),
    requireRole: (...roles: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) => next(roles.includes(req.principal?.role) ? undefined : forbidden()),
  };
});
vi.mock('@clerk/express', async (orig) => ({ ...(await orig<object>()), getAuth: (req: any) => ({ userId: req.header('x-test-user') ?? null }) }));
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {}, isOnboarded: async () => false, searchUsers: async () => [], inviteUser: async () => 'sent', findUserByEmail: async () => null,
  hasVerifiedEmail: async () => true, getUserEmail: async (id: string) => `${id}@example.com`, deleteLogin: async () => {}, lockLogin: async () => {}, hasPassword: async () => false,
  describeUsers: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { id, name: id, email: `${id}@example.com` }])),
}));
const sent = vi.hoisted(() => [] as { to: string; template: string; data: Record<string, string> }[]);
vi.mock('../services/email.js', () => ({ teamAddress: () => null, sendTemplate: async (o: any) => { sent.push(o); return { status: 'accepted', providerId: 'x' }; } }));

let mongod: MongoMemoryServer, app: import('express').Express;
const { Quote } = await import('../models/Quote.js');
const { Invoice, Payment } = await import('../models/Invoice.js');
const { Retainer } = await import('../models/Retainer.js');
const { DeliveryItem, Onboarding, Project } = await import('../models/Work.js');
const { Handover } = await import('../models/Handover.js');
const { FileAsset } = await import('../models/FileAsset.js');
const { Invitation, Membership } = await import('../models/Team.js');
const { Meeting, Notification, SupportRequest } = await import('../models/Desk.js');
const { AuditEvent, Client, Expense, Task } = await import('../models/Admin.js');
const { Inquiry } = await import('../models/Inquiry.js');
const { Closure } = await import('../models/Closure.js');
const { Testimonial } = await import('../models/Testimonial.js');
const { Offer, OfferHold } = await import('../models/Offer.js');
const { forgetFlags } = await import('../services/flags.js');
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(async () => { await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({}))); forgetFlags(); sent.length = 0; vi.restoreAllMocks(); });

const DAY = 864e5, now = () => Date.now(), ago = (d: number) => new Date(now() - d * DAY), ahead = (d: number) => ago(-d);
const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const as = (id: string) => ({ 'x-test-user': id });
const get = (path: string, who: object = staff) => request(app).get(path).set(who as Record<string, string>);
const post = (path: string, body: object = {}, who: object = staff) => request(app).post(path).set(who as Record<string, string>).send(body);
const patch = (path: string, body: object, who: object = staff) => request(app).patch(path).set(who as Record<string, string>).send(body);
const join = (memberId: string, ownerId = 'boss', o: object = {}) => Membership.create({ ownerId, memberId, email: `${memberId}@example.com`, ...o });
const titles = async (id: string) => (await Notification.find({ clerkUserId: id })).map((n) => n.title);
const mails = (template: string) => sent.filter((s) => s.template === template).map((s) => s.to).sort();
let n = 0;
const invoice = (o: object = {}) => Invoice.create({ number: `HX-${++n}`, clerkUserId: 'boss', clientName: 'Boss', clientEmail: 'boss@example.com', currency: 'JMD', lineItems: [{ description: 'Work', quantity: 1, unitAmount: 1000 }], total: 1000, status: 'draft', ...o });
const proposal = async (o: object = {}) => (await post('/api/quotes/staff', { title: 'Site', clientId: 'boss', contact: { name: 'Boss', email: 'boss@example.com' }, tierId: 'starter', items: [], customLines: [], ...o }).expect(201)).body.data;
const send = async (id: string) => { const r = (await post(`/api/quotes/${id}/send`).expect(200)).body.data; return { ...r, path: new URL(r.viewUrl).pathname as string }; };
const accept = (path: string) => request(app).post(path).type('form').send({ typedName: 'Boss', agree: 'yes', terms: legalJson.version });
const ask = (who: string) => post('/api/quotes', { tierId: 'starter', items: [{ id: 'page', qty: 1 }], name: 'Mel', email: `${who}@example.com`, consent: true }, as(who)).expect(201);

describe('quotes from someone on a client’s team', () => {
  it('are filed under the account, all the way to the project and invoice', async () => {
    await join('mel');
    const id = (await ask('mel')).body.data.id;
    expect((await Quote.findById(id))!.clerkUserId).toBe('boss');
    expect((await get('/api/quotes', as('boss'))).body.data).toHaveLength(1);
    await get(`/api/quotes/${id}`, as('boss')).expect(200);
    await get(`/api/quotes/${id}`, as('mel')).expect(200); // they sent it
    await Quote.updateOne({ _id: id }, { status: 'accepted' });
    const r = (await post(`/api/quotes/${id}/convert`, { projectName: 'Shop' }).expect(201)).body.data;
    expect((await Project.findById(r.projectId))!.clerkUserId).toBe('boss');
    expect((await Invoice.findById(r.invoiceId))!.clerkUserId).toBe('boss');
  });
  it('don’t show the account’s other prices to a member without invoice access', async () => {
    await join('mel'); await join('books', 'boss', { canBill: true });
    const id = (await ask('boss')).body.data.id;
    expect((await get('/api/quotes', as('mel'))).body.data).toHaveLength(0);
    await get(`/api/quotes/${id}`, as('mel')).expect(404);
    expect((await get('/api/quotes', as('books'))).body.data).toHaveLength(1);
  });
  it('nor any invoice, or where to pay it', async () => {
    await join('mel'); await join('books', 'boss', { canBill: true });
    const inv = await Invoice.create({ number: 'HX-PAYTO', clerkUserId: 'boss', clientName: 'Boss', clientEmail: 'boss@example.com', currency: 'JMD', lineItems: [{ description: 'x', quantity: 1, unitAmount: 100 }], total: 100, status: 'issued', issuedAt: new Date() });
    await get(`/api/invoices/${inv.id}`, as('mel')).expect(403);
    expect((await get(`/api/invoices/${inv.id}`, as('books')).expect(200)).body.data).toHaveProperty('payTo');
  });
  it('sent before this was fixed still convert to the account', async () => {
    await join('mel');
    const id = (await ask('mel')).body.data.id;
    await Quote.updateOne({ _id: id }, { status: 'accepted', clerkUserId: 'mel' });
    const r = (await post(`/api/quotes/${id}/convert`, { projectName: 'Shop' }).expect(201)).body.data;
    expect((await Project.findById(r.projectId))!.clerkUserId).toBe('boss');
    expect((await Quote.findById(id))!.clerkUserId).toBe('boss');
  });
});

describe('moving what was filed under a team member', () => {
  it('lists first, moves with save, and does nothing the second time', async () => {
    const { moveMemberRecords } = await import('../services/memberRecords.js');
    const m = await join('mel');
    await Membership.collection.updateOne({ _id: m._id }, { $set: { createdAt: ago(10) } });
    const id = (await ask('mel')).body.data.id;
    const p = await Project.create({ clerkUserId: 'mel', name: 'Shop', quoteId: id });
    const i = await invoice({ clerkUserId: 'mel' });
    await Handover.create({ clerkUserId: 'mel', projectId: p.id });
    await DeliveryItem.create({ clerkUserId: 'mel', quoteId: id, projectId: p._id, addonId: 'page', name: 'Page', qty: 1, billing: 'one-time' });
    await Retainer.create({ clientId: 'mel', clientName: 'Mel', clientEmail: 'mel@example.com', title: 'Monthly', quoteId: id, lines: [{ description: 'Care', quantity: 1, unitAmount: 100 }], currency: 'JMD', dayOfMonth: 1, status: 'paused' });
    await Quote.updateOne({ _id: id }, { clerkUserId: 'mel', projectId: p._id, invoiceId: i._id, status: 'converted' });
    const old = await Quote.create({ ...(await Quote.findById(id).lean())!, _id: new mongoose.Types.ObjectId(), number: 'Q-OLD', projectId: undefined, invoiceId: undefined });
    await Quote.collection.updateOne({ _id: old._id }, { $set: { createdAt: ago(20) } }); // their own, from before they joined

    const list = await moveMemberRecords(false);
    expect(list.moves).toHaveLength(1); expect(list.moves[0]).toMatchObject({ member: 'mel', owner: 'boss', invoices: 1, projects: 1 });
    expect(list.before).toEqual(['Q-OLD']);
    expect((await Project.findById(p.id))!.clerkUserId).toBe('mel');
    await moveMemberRecords(true);
    for (const M of [Project, Invoice, Handover, DeliveryItem] as any[]) expect((await M.findOne()).clerkUserId).toBe('boss');
    expect((await Retainer.findOne())!.clientId).toBe('boss');
    expect((await Quote.findById(old._id))!.clerkUserId).toBe('mel');
    expect((await moveMemberRecords(true)).moves).toHaveLength(0);
  });
});

describe('money totals', () => {
  it('count every invoice, expense and enquiry, not the newest few', async () => {
    const row = (i: number, o: object) => ({ number: `T-${i}`, clerkUserId: 'boss', clientName: 'B', clientEmail: 'b@example.com', currency: 'JMD', lineItems: [{ description: 'x', quantity: 1, unitAmount: 100 }], total: 100, ...o });
    await Invoice.insertMany(Array.from({ length: 230 }, (_, i) => row(i, { status: 'paid', issuedAt: ago(40), paidAt: ago(1) })));
    await Invoice.insertMany([
      row(900, { status: 'issued', issuedAt: ago(40), dueDate: ago(5) }), row(901, { status: 'issued', issuedAt: ago(1), dueDate: ahead(5) }), row(902, { status: 'draft' }),
      row(903, { status: 'paid', paidAt: ago(60) }), row(904, { status: 'refunded', paidAt: ago(60), refundedAt: ago(1) }), row(905, { status: 'paid', paidAt: ago(1), currency: 'USD' }),
    ]);
    await Expense.insertMany(Array.from({ length: 510 }, () => ({ date: ago(2), amount: 10, category: 'hosting', createdBy: 's' })));
    await Expense.create({ date: ago(90), amount: 999, createdBy: 's' });
    await Inquiry.insertMany(Array.from({ length: 205 }, (_, i) => ({ name: 'K', email: `k${i}@example.com`, message: 'Hello there', consent: true, source: i < 5 ? undefined : 'google' })));
    const d = (await get(`/api/staff/reports/summary?from=${ago(30).toISOString()}`).expect(200)).body.data;
    expect(d).toMatchObject({
      currency: 'JMD', otherCurrencies: ['USD'], revenue: { total: 230 * 100 - 100, count: 230 }, refunds: { total: 100, count: 1 },
      receivables: { total: 200, count: 2 }, overdue: { total: 100, count: 1 }, drafts: 1, expenses: { total: 5100, count: 510 }, byCategory: [{ category: 'hosting', total: 5100 }],
    });
    expect(d.enquiries).toEqual(expect.arrayContaining([{ source: 'google', count: 200 }, { source: '', count: 5 }]));
    await get('/api/staff/reports/summary', as('boss')).expect(403);
  });

  it('export what was paid in the period, and take refunds off', async () => {
    await invoice({ number: 'HX-A', status: 'paid', issuedAt: ago(40), paidAt: ago(3) });
    await invoice({ number: 'HX-B', status: 'refunded', issuedAt: ago(4), paidAt: ago(3), refundedAt: ago(2) });
    await invoice({ number: 'HX-C', status: 'refunded', issuedAt: ago(50), paidAt: ago(45), refundedAt: ago(2) });
    await invoice({ number: 'HX-D', status: 'paid', issuedAt: ago(50), paidAt: ago(45) });
    const text = (await get(`/api/staff/reports/export.csv?from=${ago(30).toISOString()}`).expect(200)).text;
    const rows = text.trim().split('\n').map((l) => l.split(',')), at = (k: string) => rows[0]!.indexOf(k);
    const of = (ref: string) => rows.filter((r) => r[at('reference')] === ref).map((r) => [r[at('type')], r[at('amount')]]);
    expect(of('HX-A')).toEqual([['income', '10.00']]);
    expect(of('HX-B')).toEqual([['income', '10.00'], ['refund', '-10.00']]);
    expect(of('HX-C')).toEqual([['refund', '-10.00']]);
    expect(of('HX-D')).toEqual([]);
    expect(rows.find((r) => r[at('reference')] === 'HX-A')![at('paid on')]).toMatch(/^\d{4}-\d\d-\d\d$/);
  });
});

describe('promos', () => {
  const offer = (o: object = {}) => Offer.create({ name: 'Small', amount: 5000, startsAt: ago(5), endsAt: ahead(5), ...o });
  const day = (d: Date) => new Date(d.getTime() - 5 * 36e5).toISOString().slice(0, 10);
  const hold = (o: InstanceType<typeof Offer>, x: object = {}) => OfferHold.create({ offerId: o._id, name: o.name, amount: o.amount, clerkUserId: 'boss', source: 'quote', engagedAt: ago(1), heldUntil: ahead(60), ...x });
  it('that run longer keep it longer for people who have it, and never shorter', async () => {
    const o = await offer(); const a = await hold(o), b = await hold(o, { clerkUserId: 'kim', heldUntil: ahead(300) }), used = await hold(o, { clerkUserId: 'sam', usedAt: ago(1) });
    await patch(`/api/staff/offers/${o.id}`, { endsOn: day(ahead(120)) }).expect(200);
    const until = async (h: { _id: unknown }) => (await OfferHold.findById(h._id))!.heldUntil.getTime();
    expect(await until(a)).toBe((await Offer.findById(o.id))!.endsAt.getTime() - 1);
    expect(await until(b)).toBe(b.heldUntil.getTime()); expect(await until(used)).toBe(used.heldUntil.getTime());
    await patch(`/api/staff/offers/${o.id}`, { endsOn: day(ahead(10)) }).expect(200);
    expect(await until(a)).toBeGreaterThan(now() + 100 * DAY);
  });
  it('show the bigger one, which is the one the proposal gets', async () => {
    await hold(await offer({ startsAt: ago(50), endsAt: ago(20) }));
    await offer({ name: 'Big', amount: 9000 });
    const shown = (await get('/api/staff/offers/for?clientId=boss&email=boss@example.com')).body.data;
    expect(shown).toMatchObject({ name: 'Big', amount: 9000 });
    expect((await proposal({ useOffer: true })).versions[0]).toMatchObject({ discount: 9000, offer: { name: 'Big' } });
  });
});

describe('proposals', () => {
  it('without a date are valid 30 days once sent', async () => {
    const q = (await send((await proposal())._id)).quote;
    const until = new Date(q.versions[0].validUntil).getTime();
    expect(Math.abs(until - (now() + 30 * DAY))).toBeLessThan(60_000);
    expect(sent.find((s) => s.template === 'proposal')!.data.proposal_expires).toBeTruthy();
  });
  it('get a new date when the last version’s has passed', async () => {
    const id = (await proposal())._id; await send(id);
    await Quote.updateOne({ _id: id }, { $set: { 'versions.0.validUntil': ago(3) } });
    const q = (await post(`/api/quotes/${id}/versions`, {}).expect(201)).body.data;
    expect(new Date(q.versions[1].validUntil).getTime()).toBeGreaterThan(now() + 29 * DAY);
    await send(id);
  });
  it('tell the client in the portal', async () => {
    const id = (await proposal())._id; await send(id);
    expect((await titles('boss')).join()).toContain('is ready');
    await patch(`/api/quotes/${id}/status`, { status: 'declined' }).expect(200);
    expect((await titles('boss')).join()).toContain('is declined');
  });
  it('can’t be changed by a save that started before the client accepted', async () => {
    const id = (await proposal())._id, { path } = await send(id);
    const stale = (await Quote.findById(id))!; // staff opened it
    await accept(path).expect(200);
    stale.status = 'declined'; stale.tierId = 'other';
    await expect(stale.save()).rejects.toMatchObject({ name: 'VersionError' });
    expect(await Quote.findById(id)).toMatchObject({ status: 'accepted', tierId: 'starter' });
  });
  it('answer “this changed” instead of a server error when that happens', async () => {
    const id = (await proposal())._id; await send(id);
    const real = Quote.prototype.save;
    vi.spyOn(Quote.prototype, 'save').mockImplementationOnce(async function (this: any) { await Quote.updateOne({ _id: id }, { $inc: { __v: 1 } }); return real.call(this); });
    expect((await post(`/api/quotes/${id}/versions`, {}).expect(409)).body.error.code).toBe('changed');
  });
});

describe('accounts and teams', () => {
  it('deleted in Clerk: the review, contact answers and unused promo go too', async () => {
    const { forgetUser } = await import('../services/accounts.js');
    await Testimonial.collection.insertOne({ clerkUserId: 'boss', quote: 'Great' });
    await Onboarding.create({ clerkUserId: 'boss', answers: { contact: '876', org: 'Boss Ltd' }, details: { email: 'x@example.com' } });
    const o = await Offer.create({ name: 'Small', amount: 5, startsAt: ago(5), endsAt: ahead(5) });
    await OfferHold.create({ offerId: o._id, name: 'Small', amount: 5, clerkUserId: 'boss', source: 'quote', engagedAt: ago(1), heldUntil: ahead(9) });
    await Client.create({ name: 'Boss', email: 'boss@example.com', phone: '876', linkedTo: 'boss', createdBy: 's' });
    await Closure.create({ clerkUserId: 'boss', name: 'Boss', closesAt: ahead(9), clearsAt: ahead(60) });
    await invoice();
    await forgetUser('boss');
    expect(await Testimonial.countDocuments()).toBe(0); expect(await OfferHold.countDocuments()).toBe(0);
    const a = (await Onboarding.findOne().lean())! as any;
    expect(a.answers).toEqual({ org: 'Boss Ltd' }); expect(a.details?.email).toBeUndefined();
    expect((await Client.findOne().lean())).not.toHaveProperty('email');
    expect((await Closure.findOne())!.state).toBe('cleared'); // nothing left to lock or clear
    expect(await Invoice.countDocuments()).toBe(1); // business records stay
  });
  it('can’t be deleted while an accepted proposal waits to become a project', async () => {
    const { blockers } = await import('../services/closure.js');
    const id = (await proposal())._id; await accept((await send(id)).path);
    expect(await blockers('boss')).toEqual([{ kind: 'proposal', count: 1, names: ['Site'] }]);
  });
  it.each([
    ['a quote', () => ask('solo')],
    ['a file', () => FileAsset.create({ clerkUserId: 'solo', uploadedBy: 'solo', name: 'a.pdf', publicId: 'clients/solo/a', resourceType: 'raw', bytes: 1 })],
    ['a support request', () => SupportRequest.create({ ref: 'SUP-1', clerkUserId: 'solo', email: 'solo@example.com', subject: 'Help', message: 'Please help me' })],
    ['a meeting', () => Meeting.create({ clerkUserId: 'solo', email: 'solo@example.com', title: 'Chat' })],
  ])('someone with %s of their own keeps it, and can join an organization as well', async (_w, make) => {
    await make();
    const inv = await Invitation.create({ ownerId: 'boss', email: 'solo@example.com', invitedBy: 'boss' });
    await post(`/api/team/invites/${inv.id}/accept`, {}, as('solo')).expect(200);
    const { Organization } = await import('../models/Team.js');
    expect(await Organization.exists({ accountId: 'solo', ownerPerson: 'solo' })).toBeTruthy(); // theirs to open, next to the one they joined
  });
  it('a meeting that is over doesn’t count as work of their own', async () => {
    await Meeting.create({ clerkUserId: 'solo', email: 'solo@example.com', title: 'Chat', status: 'confirmed', startsAt: ago(3), durationMinutes: 30 });
    const inv = await Invitation.create({ ownerId: 'boss', email: 'solo@example.com', invitedBy: 'boss' });
    await post(`/api/team/invites/${inv.id}/accept`, {}, as('solo')).expect(200);
    expect(await Membership.countDocuments({ memberId: 'solo' })).toBe(1);
  });
  it('linking a client can be tried again after it failed, and works for someone in an organization too', async () => {
    const c = await Client.create({ name: 'Kim', createdBy: 's' }), from = `local_${c.id}`;
    await Project.create({ clerkUserId: from, name: 'Site' });
    await join('mel');
    const other = await Client.create({ name: 'Mel', createdBy: 's' });
    await post(`/api/staff/clients/local_${other.id}/link`, { clerkUserId: 'mel' }).expect(200);
    vi.spyOn(Invoice, 'updateMany').mockImplementationOnce(() => { throw new Error('database went away'); });
    await post(`/api/staff/clients/${from}/link`, { clerkUserId: 'kim' }).expect(500);
    await post(`/api/staff/clients/${from}/link`, { clerkUserId: 'kim' }).expect(200);
    expect((await Project.findOne())!.clerkUserId).toBe('kim');
    await post(`/api/staff/clients/${from}/link`, { clerkUserId: 'other' }).expect(409);
  });
  it('two clients can’t end up with the same email by editing one', async () => {
    await Client.create({ name: 'A', email: 'a@example.com', createdBy: 's' });
    const b = await Client.create({ name: 'B', email: 'b@example.com', createdBy: 's' });
    await patch(`/api/staff/clients/local_${b.id}`, { email: 'A@example.com' }).expect(409);
    await patch(`/api/staff/clients/local_${b.id}`, { email: 'b@example.com', name: 'Bea' }).expect(200);
    expect((await Client.findById(b.id))!.email).toBe('b@example.com');
  });
});

describe('messages', () => {
  it('a new meeting length is emailed, there and back, and saving the same isn’t', async () => {
    const startsAt = ahead(3).toISOString(), body = { startsAt, durationMinutes: 30, timezone: 'America/Jamaica' };
    const m = await Meeting.create({ clerkUserId: 'boss', email: 'boss@example.com', title: 'Chat' });
    const confirm = (o: object = {}) => post(`/api/meetings/${m.id}/confirm`, { ...body, ...o }).expect(200);
    await confirm(); expect(mails('meeting-confirm')).toHaveLength(1);
    await confirm(); expect(mails('meeting-confirm')).toHaveLength(1);
    await confirm({ durationMinutes: 60 }); expect(mails('meeting-confirm')).toHaveLength(2);
    await confirm(); expect(mails('meeting-confirm')).toHaveLength(3);
  });
  it('the whole team is reminded of a meeting', async () => {
    await join('mel');
    const m = await Meeting.create({ clerkUserId: 'boss', email: 'mel@example.com', title: 'Chat', status: 'confirmed', startsAt: new Date(now() + 24 * 36e5), durationMinutes: 30 });
    await Meeting.collection.updateOne({ _id: m._id }, { $set: { updatedAt: ago(1) } });
    const { meetingReminders } = await import('../jobs/meetingReminders.js');
    await meetingReminders.run(new Date()); await meetingReminders.run(new Date());
    expect(mails('meeting-reminder')).toEqual(['boss@example.com', 'mel@example.com']);
  });
  it('a resolved request reaches whoever opened it', async () => {
    await join('mel');
    const t = await SupportRequest.create({ ref: 'SUP-1', clerkUserId: 'boss', openedBy: 'mel', email: 'mel@example.com', subject: 'Help', message: 'Please help me' });
    await post(`/api/support/${t.id}/resolve`).expect(200);
    expect(await titles('mel')).toEqual(['SUP-1 resolved']); expect(await titles('boss')).toEqual(['SUP-1 resolved']);
  });
  it('a refund is shown to the owner and those who see invoices', async () => {
    await join('mel'); await join('books', 'boss', { canBill: true });
    const i = await invoice({ status: 'paid', paidAt: ago(1) });
    expect((await post(`/api/invoices/${i.id}/refund`).expect(200)).body.data.refundedAt).toBeTruthy();
    for (const who of ['boss', 'books']) expect((await titles(who)).join()).toContain('refunded');
    expect(await titles('mel')).toEqual([]);
  });
});

describe('two taps at once', () => {
  it('an invoice can’t be both paid and cancelled', async () => {
    for (let i = 0; i < 8; i++) {
      const inv = await invoice({ status: 'issued', issuedAt: ago(1) });
      const r = await Promise.all([post(`/api/invoices/${inv.id}/mark-paid`), post(`/api/invoices/${inv.id}/void`)]);
      const end = (await Invoice.findById(inv.id))!, paid = await Payment.countDocuments({ invoiceId: inv._id, status: 'paid' });
      expect(paid).toBe(end.status === 'paid' ? 1 : 0);
      expect(r.filter((x) => x.status === 200)).toHaveLength(1);
    }
  });
  it('a draft edited while it is issued doesn’t change after', async () => {
    const inv = await invoice({ dueDate: ahead(5) }), stale = (await Invoice.findById(inv.id))!;
    await post(`/api/invoices/${inv.id}/issue`).expect(200);
    stale.total = 5; await expect(stale.save()).rejects.toMatchObject({ name: 'VersionError' });
  });
  it('a timer starts once', async () => {
    const t = await Task.create({ title: 'Do it', createdBy: 's' });
    const r = await Promise.all([1, 2, 3].map(() => post(`/api/tasks/${t.id}/timer/start`)));
    expect(r.map((x) => x.status).sort()).toEqual([200, 409, 409]);
    const s = await Promise.all([1, 2].map(() => post(`/api/tasks/${t.id}/timer/stop`)));
    expect(s.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((await Task.findById(t.id))!.timeEntries).toHaveLength(1);
  });
});

describe('one record at a time', () => {
  it('each opens by its id, and clients only see their own', async () => {
    const p = await Project.create({ clerkUserId: 'boss', name: 'Site' });
    const m = await Meeting.create({ clerkUserId: 'boss', email: 'b@example.com', title: 'Chat' });
    const s = await SupportRequest.create({ ref: 'SUP-1', clerkUserId: 'boss', email: 'b@example.com', subject: 'Help', message: 'Please help me' });
    const d = await DeliveryItem.create({ clerkUserId: 'boss', quoteId: p._id, projectId: p._id, addonId: 'page', name: 'Page', qty: 1, billing: 'one-time' });
    const x = await Expense.create({ date: ago(1), amount: 5, createdBy: 's' });
    for (const path of [`/api/meetings/${m.id}`, `/api/support/${s.id}`, `/api/delivery/${d.id}`]) {
      await get(path).expect(200); await get(path, as('boss')).expect(200); await get(path, as('kim')).expect(404);
    }
    await get(`/api/staff/expenses/${x.id}`).expect(200); await get(`/api/staff/expenses/${x.id}`, as('boss')).expect(403);
    expect((await get(`/api/handover/${p.id}`).expect(200)).body.data).toBeNull();
    await Handover.create({ clerkUserId: 'boss', projectId: p.id });
    expect((await get(`/api/handover/${p.id}`)).body.data.projectId).toBe(p.id);
    await get(`/api/handover/${p.id}`, as('kim')).expect(404);
    await get('/api/meetings/nope').expect(404);
  });
});

describe('the handover checklist', () => {
  const list = [{ title: 'Logins', owner: 'client', done: false }, { title: 'Review', owner: 'client', done: false }];
  it('ticks the item the client saw, wherever it is now', async () => {
    const p = await Project.create({ clerkUserId: 'boss', name: 'Site' });
    await Handover.create({ clerkUserId: 'boss', projectId: p.id, checklist: [...list].reverse() }); // they saw Logins first
    const tick = (i: number, title?: string) => patch(`/api/handover/${p.id}/checklist/${i}`, { done: true, title }, as('boss'));
    const r = (await tick(0, 'Logins').expect(200)).body.data.checklist;
    expect(r.map((c: any) => [c.title, c.done])).toEqual([['Review', false], ['Logins', true]]);
    await tick(0, 'Gone').expect(409);
    await tick(0).expect(200); // an older page that sends no title
  });
  it('refuses a save made from an old copy, and keeps the client’s tick', async () => {
    const p = await Project.create({ clerkUserId: 'boss', name: 'Site' });
    const put = (body: object) => request(app).put(`/api/handover/${p.id}`).set(staff).send(body);
    const first = (await put({ checklist: list, updatedAt: null }).expect(200)).body.data;
    await patch(`/api/handover/${p.id}/checklist/0`, { done: true, title: 'Logins' }, as('boss')).expect(200);
    expect((await put({ checklist: list, updatedAt: first.updatedAt }).expect(409)).body.error.code).toBe('changed');
    await put({ checklist: [], updatedAt: null }).expect(409); // thought there was none
    expect((await Handover.findOne())!.checklist[0]!.done).toBe(true);
    const fresh = (await get(`/api/handover/${p.id}`)).body.data;
    await put({ checklist: fresh.checklist, updatedAt: fresh.updatedAt }).expect(200);
  });
});

it('the history says so when a project’s status and milestones change together', async () => {
  const p = await Project.create({ clerkUserId: 'boss', name: 'Site', status: 'onboarding' });
  await patch(`/api/projects/${p.id}`, { status: 'design', milestones: [{ title: 'Plan', done: true }] });
  expect((await AuditEvent.findOne({ entityId: p.id }))!.summary).toMatch(/moved to .*milestones updated/);
});
