import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Finished websites, matching clients to accounts by email, and emails sent to a chosen address. Clerk is a stand-in.
const accounts: Record<string, { email: string; verified?: boolean; role?: string }> = {};
let clerkDown = false;
const user = (id: string) => { const a = accounts[id]!; return { id, publicMetadata: { role: a.role }, unsafeMetadata: {}, firstName: id, lastName: '', hasImage: false, primaryEmailAddressId: 'e', emailAddresses: [{ id: 'e', emailAddress: a.email, verification: { status: a.verified === false ? 'unverified' : 'verified' } }] }; };
vi.mock('@clerk/express', async (orig) => ({
  ...(await orig<object>()), getAuth: () => ({ userId: null }),
  clerkClient: {
    users: {
      getUser: async (id: string) => { if (clerkDown || !accounts[id]) throw new Error('404'); return user(id); },
      getUserList: async (q: { emailAddress?: string[]; userId?: string[] }) => { if (clerkDown) throw new Error('down'); return { data: Object.keys(accounts).map(user).filter((u) => (!q.emailAddress || q.emailAddress.includes(u.emailAddresses[0]!.emailAddress.toLowerCase())) && (!q.userId || q.userId.includes(u.id))) }; },
    },
    invitations: { getInvitationList: async () => ({ data: [] }) },
  },
}));
vi.mock('@clerk/express/webhooks', () => ({ verifyWebhook: async (req: any) => JSON.parse(req.body.toString()) }));
vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  const pass = (_q: unknown, _s: unknown, next: () => void) => next();
  return {
    clerkConfigured: true, forgetRole: () => {}, authenticate: pass, optionalAuth: pass, ownerOrStaff: pass, canSeeInvoices: () => true,
    requireAuth: (req: any, _s: unknown, next: (e?: unknown) => void) => { const id = req.header('x-id'); if (!id) return next(unauthorized()); req.principal = { clerkUserId: id, role: accounts[id]?.role ?? 'client', orgRole: 'owner' }; next(); },
    requireRole: (...r: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) => (r.includes(req.principal?.role) ? next() : next(forbidden())),
  };
});
const alerts: { title: string; body?: string }[] = [], bells: string[] = [];
vi.mock('../services/push.js', async (orig) => ({ ...(await orig<object>()), notifyStaff: async (n: { title: string; body?: string }) => { alerts.push(n); }, pushNotification: async (id: string) => { bells.push(id); } }));
const sent: { sender?: string; to: string; template: string; subject: string; html: string; text: string }[] = [];
vi.mock('../services/email.js', async (orig) => {
  const { renderEmail } = await import('../email/templates.js');
  return { ...(await orig<object>()), sendTemplate: async (o: { sender?: string; to: string; template: string; data: Record<string, string> }) => { sent.push({ sender: o.sender, to: o.to, template: o.template, ...renderEmail(o.template, o.data, { defaults: { privacy_url: 'https://app.test/p', team_email: 'team@app.test' }, allowHttp: true }) }); return { status: 'accepted', providerId: 'x' }; } };
});

let mongod: MongoMemoryServer; let app: import('express').Express;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  Object.assign(process.env, { MONGODB_URI: mongod.getUri(), PORTAL_ENABLED: 'true', CLERK_WEBHOOK_SIGNING_SECRET: 'whsec_test', FEEDBACK_URL: 'https://app.test/feedback' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(() => { clerkDown = false; alerts.length = 0; bells.length = 0; sent.length = 0; accounts.admin = { email: 'admin@x.co', role: 'admin' }; });

const post = (path: string, body: object) => request(app).post(path).set({ 'x-id': 'admin' }).send(body);
const get = (path: string, id = 'admin') => request(app).get(path).set({ 'x-id': id });
const add = async (name: string, extra = {}) => (await post('/api/staff/clients', { name, email: `${name}@x.co`, ...extra })).body.data as { id: string; linkedTo?: string };
const site = (clerkUserId: string, extra = {}) => post('/api/projects', { clerkUserId, name: 'Old site', status: 'launched', clientEmail: 'no@x.co', website: { url: 'https://old.example', launchedAt: new Date(Date.now() - 20 * 864e5) }, ...extra });
const names = async (id: string) => (await get('/api/projects', id)).body.data.map((p: { name: string }) => p.name);

describe('a website finished before it was added', () => {
  it('is saved with its address, quietly, and nothing automatic follows', async () => {
    const c = await add('fin'), r = await site(c.id);
    expect([r.status, r.body.data.status]).toEqual([201, 'launched']);
    const { Handover } = await import('../models/Handover.js');
    expect((await Handover.findOne({ projectId: r.body.data._id }))!.liveUrl).toBe('https://old.example');
    expect((await get(`/api/projects?clientId=${c.id}`)).body.data[0].code).toMatch(/^HK-/);
    const { feedbackRequests } = await import('../jobs/feedbackRequests.js');
    await feedbackRequests.run(new Date());
    expect([sent, bells, alerts]).toEqual([[], [], []]);
    const { Project } = await import('../models/Work.js'); // the same launch without the mark does get asked, so the check above means something
    await Project.updateOne({ _id: r.body.data._id }, { $unset: { addedFinished: 1 } }); await feedbackRequests.run(new Date());
    expect(sent.map((s) => s.template)).toEqual(['feedback']);
  });
  it('saves nothing when something is wrong', async () => {
    const { Project } = await import('../models/Work.js'); const before = await Project.countDocuments();
    for (const x of [{ website: { url: 'http://old.example' } }, { website: undefined }, { website: { url: 'https://o.example', launchedAt: '2099-01-01' } }, { status: 'onboarding' }]) expect((await site('local_1', x)).status).toBe(422);
    const { Handover } = await import('../models/Handover.js'); const fail = vi.spyOn(Handover, 'create').mockRejectedValueOnce(new Error('x') as never);
    expect((await site('local_1')).status).toBe(500); fail.mockRestore();
    await expect.poll(() => alerts.map((a) => a.title)).toEqual(['The API had an error']); // staff hear of it just after the answer
    expect(await Project.countDocuments()).toBe(before);
  });
});

describe('matching a client to their account by email', () => {
  const me = async (id: string) => (await get('/api/me', id)).body.data;
  it('happens when they open the portal: projects there, no onboarding, team told once', async () => {
    const c = await add('ann', { phone: '876-555-0100' }); await site(c.id);
    accounts.u_ann = { email: 'Ann@x.co' };
    const first = await me('u_ann');
    expect([first.matched, first.onboarding, await names('u_ann')]).toEqual([true, 'done', ['Old site']]);
    expect((await me('u_ann')).matched).toBeUndefined();
    expect(alerts.map((a) => a.title)).toEqual(['ann joined the portal']);
    expect((await get('/api/staff/clients/u_ann')).body.data.phone).toBe('876-555-0100');
  });
  it('happens on sign-up, through Clerk', async () => {
    const c = await add('web'); await site(c.id); accounts.u_web = { email: 'web@x.co' };
    const u = user('u_web');
    const evt = { type: 'user.created', data: { id: 'u_web', first_name: 'W', public_metadata: {}, primary_email_address_id: 'e', email_addresses: [{ id: 'e', email_address: u.emailAddresses[0]!.emailAddress, verification: { status: 'verified' } }] } };
    expect((await request(app).post('/api/webhooks/clerk').set('Content-Type', 'application/json').send(JSON.stringify(evt))).status).toBe(204);
    expect(await names('u_web')).toEqual(['Old site']);
  });
  it('happens at once when staff add, or correct, a client who has an account', async () => {
    accounts.u_had = { email: 'had@x.co' };
    const c = await add('had'); expect([c.id, c.linkedTo]).toEqual(['u_had', 'u_had']);
    accounts.u_fix = { email: 'fix@x.co' };
    const w = (await post('/api/staff/clients', { name: 'Fix', email: 'typo@x.co' })).body.data; await site(w.id);
    const r = await request(app).patch(`/api/staff/clients/${w.id}`).set({ 'x-id': 'admin' }).send({ email: 'fix@x.co' });
    expect([r.body.data.id, await names('u_fix'), alerts]).toEqual(['u_fix', ['Old site'], []]);
  });
  it('never for an unproven email, a team member, someone invited to a team, or two clients with one email', async () => {
    const { Client } = await import('../models/Admin.js'); const { Membership, Invitation } = await import('../models/Team.js');
    for (const n of ['fake', 'member', 'guest', 'twin']) await site((await add(n)).id);
    accounts.u_fake = { email: 'fake@x.co', verified: false }; accounts.u_member = { email: 'member@x.co' }; accounts.u_guest = { email: 'guest@x.co' }; accounts.u_twin = { email: 'twin@x.co' };
    await Membership.collection.insertOne({ memberId: 'u_member', ownerId: 'o' }); await Invitation.collection.insertOne({ email: 'guest@x.co', ownerId: 'o', invitedBy: 'o', status: 'pending', createdAt: new Date() });
    await Client.create({ name: 'Twin two', email: 'twin@x.co', createdBy: 'admin' });
    for (const id of ['u_fake', 'u_member', 'u_guest', 'u_twin', 'u_twin']) { expect((await get('/api/me', id)).body.data.matched).toBeUndefined(); expect(await names(id)).toEqual([]); }
    expect(alerts).toHaveLength(1); expect(alerts[0]!.body).toContain('More than one');
  });
  it('a failure doesn’t block the portal, and the next visit finishes it', async () => {
    const c = await add('slow'); await site(c.id); accounts.u_slow = { email: 'slow@x.co' };
    clerkDown = true; expect((await get('/api/me', 'u_slow')).status).toBe(200); clerkDown = false;
    const { Invoice } = await import('../models/Invoice.js'); const fail = vi.spyOn(Invoice, 'updateMany').mockImplementationOnce((() => Promise.reject(new Error('x'))) as never);
    expect((await me('u_slow')).matched).toBeUndefined(); fail.mockRestore();
    expect([(await me('u_slow')).matched, await names('u_slow')]).toEqual([true, ['Old site']]);
  });
});

describe('an email to a chosen address', () => {
  const send = (body: object) => post('/api/staff/emails/send', body);
  it('works for someone who isn’t a client at all', async () => {
    const thanks = { to: 'Jo@else.co', name: 'Jo', projectName: 'Jo’s Cafe', liveUrl: 'https://jo.example', mail: { template: 'thank-you' } };
    expect((await send(thanks)).status).toBe(201);
    expect([sent[0]!.to, sent[0]!.subject]).toEqual(['jo@else.co', 'Thank you, Jo']); expect(sent[0]!.html).toContain('https://jo.example');
    expect((await send(thanks)).body.error.code).toBe('already_sent');
    expect((await send({ ...thanks, to: 'k@else.co', liveUrl: undefined })).body.error.code).toBe('no_live_url');
    expect((await send({ ...thanks, to: 'k@else.co', name: undefined })).body.error.code).toBe('no_client_name');
    for (const b of [{ ...thanks, projectName: undefined }, { ...thanks, to: 'nope' }, { ...thanks, mail: { template: 'project-id' } }, { ...thanks, mail: { template: 'timeline', previousDate: '2027-01-01', updatedDate: '2027-02-01' } }]) expect((await send(b)).status).toBe(422);
    expect((await request(app).post('/api/staff/emails/send').set({ 'x-id': 'someone' }).send(thanks)).status).toBe(403);
  });
  it('comes from the address staff pick, and only from ours', async () => {
    const mail = { template: 'final-review', stagingUrl: 'https://pick.example' };
    for (const sender of ['dashante', 'support', undefined]) expect((await send({ to: `${sender}@pick.co`, projectName: 'P', mail, sender })).status).toBe(201);
    expect(sent.map((s) => s.sender)).toEqual(['dashante', 'support', undefined]);
    expect((await send({ to: 'x@pick.co', projectName: 'P', mail, sender: 'ceo@bank.example' })).status).toBe(422);
    const c = await add('pick'), p = (await site(c.id)).body.data._id;
    expect((await post(`/api/projects/${p}/emails`, { ...mail, sender: 'dashante' })).status).toBe(201);
    expect((await post(`/api/projects/${p}/emails`, { ...mail, sender: 'nope' })).status).toBe(422);
    expect(sent.at(-1)).toMatchObject({ to: 'pick@x.co', sender: 'dashante' });
  });
  it('reads right without a project: no empty links or gaps', async () => {
    const mails = [{ template: 'maintenance', startsAt: '2027-01-01T10:00:00Z', endsAt: '2027-01-01T11:00:00Z' }, { template: 'final-review', stagingUrl: 'https://s.example' }];
    for (const mail of mails) { const r = await send({ to: 'jo@else.co', projectName: 'Cafe', mail }); expect([mail.template, r.status]).toEqual([mail.template, 201]); }
    for (const s of sent) { expect(s.html, s.template).not.toMatch(/href=""|href="#"|\{\{|undefined/); expect(s.text, s.template).not.toMatch(/\{\{|undefined/); }
  });
  it('for a client’s project: their own address counts as theirs, another gets just the email', async () => {
    const c = await add('own'); const p = (await site(c.id)).body.data._id;
    expect((await send({ to: 'accounts@own.co', projectId: p, name: 'Ms Own', mail: { template: 'final-review', stagingUrl: 'https://s.example' } })).status).toBe(201);
    expect(bells).toEqual([]);
    expect((await send({ to: 'own@x.co', projectId: p, mail: { template: 'final-review', stagingUrl: 'https://s.example' } })).status).toBe(201);
    expect(bells).toEqual([c.id]); expect(sent.map((s) => s.to)).toEqual(['accounts@own.co', 'own@x.co']);
    expect((await send({ to: 'own@x.co', projectId: p, mail: { template: 'thank-you' } })).status).toBe(201); // name and address come from what we have
    expect((await get(`/api/projects/${p}/emails`)).body.data).toHaveLength(3);
  });
});
