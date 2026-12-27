import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/hectyk-test';
  process.env.CLERK_SECRET_KEY = 'sk_test_x'; process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_x'; process.env.CLOUDINARY_CLOUD_NAME = 'demo';
});

// The real sign-in check and account lookups, with only Clerk itself stood in for.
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
// The emailed code has its own tests (fixes.test.ts).
vi.mock('../services/confirmCodes.js', () => ({ sendCode: async () => 'a•••@example.com', spendCode: async () => {} }));
vi.mock('../services/email.js', () => ({ teamAddress: () => 'team@app.test', sendTemplate: async (o: any) => { mail.push(o); return { status: 'accepted', providerId: 'x' }; } }));

vi.mock('../services/cloudinary.js', () => ({
  cloudinaryConfigured: true, clientFolder: (id: string) => `clients/${id}`,
  cloudinary: { utils: { private_download_url: () => 'https://files.test/x', api_sign_request: () => 'sig' }, api: { resource: async (id: string) => ({ bytes: id.endsWith('big') ? 9e6 : 1000 }) }, uploader: { destroy: async () => ({}) } },
}));

let mongod: MongoMemoryServer, app: import('express').Express;
const { Membership, Invitation, Organization } = await import('../models/Team.js');
const { Project, Onboarding } = await import('../models/Work.js');
const { Invoice } = await import('../models/Invoice.js');
const { Notification } = await import('../models/Desk.js');
const { FileAsset } = await import('../models/FileAsset.js');
const { Quote } = await import('../models/Quote.js');
const { Ban } = await import('../models/Ban.js');
const { Client } = await import('../models/Admin.js');
const { prepareOrganizations } = await import('../services/orgs.js');
const { emailTeam, pushToTeam } = await import('../services/teamNotify.js');
const { blockers } = await import('../services/closure.js');
const { forgetUser } = await import('../services/accounts.js');
const { contactEmail, contactFirstName } = await import('../services/clients.js');

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  clerk.people.clear(); clerk.down = false; mail.length = 0;
  for (const [id, first] of [['ann', 'Ann'], ['ben', 'Ben'], ['cat', 'Cat'], ['dan', 'Dan']]) clerk.people.set(id!, { id, password: 'right-pass', email: `${id}@example.com`, first });
  clerk.people.set('boss', { id: 'boss', password: 'x', email: 'boss@hectyk.test', first: 'Boss', role: 'admin' });
});

const as = (user: string, org?: string) => ({ 'x-test-user': user, ...(org ? { 'x-hectyk-org': org } : {}) });
const staff = { 'x-test-user': 'boss', 'x-test-role': 'admin' };
const call = (method: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string, who: Record<string, string>, body?: object) => { const r = request(app)[method](url).set(who); return body ? r.send(body) : r; };
const join = (memberId: string, ownerId: string, o: object = {}) => Membership.create({ memberId, ownerId, email: `${memberId}@example.com`, ...o });
const project = (clerkUserId: string, name: string) => Project.create({ clerkUserId, name, status: 'build' });
const invoice = (clerkUserId: string, number: string) => Invoice.create({ number, clerkUserId, clientName: 'A', clientEmail: `${number}@example.com`, currency: 'JMD', lineItems: [{ description: 'x', quantity: 1, unitAmount: 100 }], total: 100, status: 'issued', issuedAt: new Date() });
const start = async (who: string, name: string) => (await call('post', '/api/team/organizations', as(who), { name }).expect(201)).body.data.id as string;
const names = async (who: Record<string, string>) => (await call('get', '/api/projects', who).expect(200)).body.data.map((p: any) => p.name).sort();

describe('opening an organization', () => {
  it('shows only that one’s records, and never one they aren’t in', async () => {
    const second = await start('ann', 'Second Ltd');
    expect(second).toMatch(/^org_[a-f0-9]{24}$/);
    await project('ann', 'First site'); await project(second, 'Second site'); const other = await project('ben', 'Private');
    expect(await names(as('ann'))).toEqual(['First site']);
    expect(await names(as('ann', second))).toEqual(['Second site']);
    for (const org of ['ben', 'org_000000000000000000000000', 'nobody', '../ann']) expect((await call('get', '/api/projects', as('ann', org)).expect(403)).body.error.code).toBe('not_in_organization');
    expect((await call('get', '/api/projects', as('ben', second))).status).toBe(403); // knowing the id is not enough
    expect((await call('get', `/api/projects/${other.id}`, as('ann', second))).status).toBe(404);
    const inv = await invoice('ann', 'HX-1');
    expect((await call('get', `/api/invoices/${inv.id}`, as('ann', second))).status).toBe(404);
    expect((await call('get', `/api/invoices/${inv.id}`, as('ann'))).status).toBe(200);
  });
  it('/api/me lists them, and says when the one asked for isn’t theirs any more', async () => {
    const second = await start('ann', 'Second Ltd'); await join('ann', 'ben', { role: 'viewer' });
    const me = (await call('get', '/api/me', as('ann', second))).body.data;
    expect(me).toMatchObject({ ownerId: second, orgRole: 'owner', onboarding: 'done' });
    expect(me.organizations).toEqual([{ id: 'ann', name: 'Ann', role: 'owner' }, { id: second, name: 'Second Ltd', role: 'owner' }, { id: 'ben', name: 'Ben', role: 'viewer' }]);
    expect((await call('get', '/api/me', as('ann', 'cat'))).body.data).toMatchObject({ wrongOrg: true, ownerId: 'ann' });
  });
  it('someone only ever in another’s lands there, as before, and doesn’t see an empty one of their own', async () => {
    await project('ben', 'Site'); await join('ann', 'ben');
    const me = (await call('get', '/api/me', as('ann'))).body.data;
    expect(me).toMatchObject({ ownerId: 'ben', orgRole: 'member', memberRole: 'member', invoices: false });
    expect(me.organizations.map((o: any) => o.id)).toEqual(['ben']);
    expect(await start('ann', 'Mine')).toBe('ann'); // their own login's account becomes it
    expect((await call('get', '/api/me', as('ann'))).body.data.organizations.map((o: any) => [o.id, o.name])).toEqual([['ann', 'Mine'], ['ben', 'Ben']]);
  });
  it('mail and notices about an organization reach its owner', async () => {
    const second = await start('ann', 'Second Ltd');
    expect(await contactEmail(second)).toBe('ann@example.com'); expect(await contactFirstName(second)).toBe('Ann');
    await call('post', '/api/projects', staff, { clerkUserId: second, name: 'New site', status: 'onboarding' }).expect(201);
    expect(await Notification.findOne({ title: 'New site has started' }).lean()).toMatchObject({ clerkUserId: 'ann', accountId: second });
    expect((await call('post', '/api/staff/people', staff, { ids: [second, 'ann'] })).body.data).toMatchObject({ [second]: { name: 'Second Ltd', email: 'ann@example.com', owner: { id: 'ann', name: 'Ann' } }, ann: { name: 'Ann' } });
    expect((await call('get', '/api/staff/clients?q=second', staff)).body.data.map((c: any) => c.id)).toContain(second);
  });
});

describe('roles', () => {
  it('people from before keep exactly what they had', async () => {
    const p = await project('ann', 'One'); await project('ann', 'Two');
    await Membership.collection.insertMany([ // as older versions wrote them
      { ownerId: 'ann', memberId: 'ben', email: 'ben@example.com' }, { ownerId: 'ann', memberId: 'cat', email: 'cat@example.com', role: 'admin', canBill: true, allProjects: false },
      { ownerId: 'ann', memberId: 'dan', email: 'dan@example.com', role: 'member', canBill: true, allProjects: false, projectIds: [p.id] }] as never[]);
    const see = async (id: string) => [await names(as(id)), (await call('get', '/api/invoices', as(id))).status];
    expect(await see('ben')).toEqual([['One', 'Two'], 403]);
    expect(await see('cat')).toEqual([['One', 'Two'], 200]);
    expect(await see('dan')).toEqual([['One'], 200]);
    await call('post', '/api/support', as('ben'), { subject: 'A question', message: 'Could you look at this?' }).expect(201);
  });
  it('Billing sees invoices and changes nothing; View only sees neither', async () => {
    const p = await project('ann', 'One'); await join('ben', 'ann', { role: 'billing' }); await join('cat', 'ann', { role: 'viewer', canBill: true });
    expect([(await call('get', '/api/invoices', as('ben'))).status, (await call('get', '/api/invoices', as('cat'))).status]).toEqual([200, 403]);
    for (const who of ['ben', 'cat']) {
      expect(await names(as(who))).toEqual(['One']);
      const tries: [any, string, object?][] = [['post', '/api/support', { subject: 'A question', message: 'Could you look at this?' }], ['post', '/api/meetings', {}], ['post', '/api/files', {}], ['post', '/api/files/sign', {}], ['post', '/api/projects/requests', {}],
        ['post', `/api/projects/${p.id}/ask`, {}], ['put', '/api/onboarding/details', { answers: {} }], ['put', '/api/onboarding', { step: 1, answers: {} }], ['post', '/api/team/invites', { email: 'x@example.com' }], ['patch', '/api/team/organization', { name: 'Nope' }],
        ['post', '/api/team/departments', { name: 'Nope' }], ['post', '/api/team/transfer', { memberId: who }], ['patch', `/api/team/members/${who}`, { role: 'admin' }], ['delete', '/api/team/organization'], ['put', '/api/testimonials/mine', {}], ['post', '/api/projects/claim', { code: 'x' }]];
      for (const [m, url, body] of tries) { const r = await call(m, url, as(who), body); expect([url, r.status, r.body.error.code]).toEqual([url, 403, 'read_only']); }
      await call('put', '/api/preferences', as(who), { theme: 'dark' }).expect(200);
      await call('post', '/api/notifications/read-all', as(who)).expect(204);
      await call('post', '/api/team/leave', as(who)).expect(204);
    }
    expect(await Organization.countDocuments({ accountId: 'ann' })).toBe(0);
  });
  it('only the owner changes them, and it says what changed', async () => {
    await join('ben', 'ann', { role: 'admin' }); await join('cat', 'ann', { canBill: true });
    await call('patch', '/api/team/members/cat', as('ben'), { role: 'admin' }).expect(403);
    expect((await call('patch', '/api/team/members/cat', as('ann'), { role: 'viewer' }).expect(200)).body.data).toMatchObject({ role: 'viewer', canBill: false });
    expect((await call('patch', '/api/team/members/cat', as('ann'), { invoices: true })).status).toBe(422);
    expect((await call('patch', '/api/team/members/cat', as('ann'), { role: 'owner' })).status).toBe(422);
    expect((await call('patch', '/api/team/members/cat', as('ann'), { role: 'billing' })).body.data).toMatchObject({ role: 'billing', canBill: true });
    const act = (await call('get', '/api/team/activity', as('ann'))).body.data.map((e: any) => e.summary);
    expect(act).toEqual(['cat@example.com is now Billing', 'cat@example.com is now View only']);
  });
});

describe('invitations', () => {
  it('several at once: each has its own answer, and joining gives what was chosen', async () => {
    const a = await project('ann', 'One'); await project('ann', 'Two'); await join('cat', 'ann');
    const dep = (await call('post', '/api/team/departments', as('ann'), { name: 'Finance' }).expect(201)).body.data._id;
    const r = (await call('post', '/api/team/invites', as('ann'), { emails: ['Ben@Example.com', 'ben@example.com', 'nope', 'cat@example.com', 'ann@example.com', 'boss@hectyk.test'], role: 'billing', allProjects: false, projectIds: [a.id], departmentIds: [dep] }).expect(201)).body.data.results;
    expect(r.map((x: any) => [x.email, x.sent])).toEqual([['ben@example.com', true], ['nope', false], ['cat@example.com', false], ['ann@example.com', false], ['boss@hectyk.test', false]]);
    expect(mail.map((m) => [m.to, m.data.role])).toEqual([['ben@example.com', 'Billing']]);
    const [inv] = (await call('get', '/api/me', as('ben'))).body.data.invitations;
    expect(inv).toMatchObject({ organization: 'Ann', inviterName: 'Ann', role: 'billing', invoices: true });
    await call('post', `/api/team/invites/${inv.id}/accept`, as('dan')).expect(404);
    await call('post', `/api/team/invites/${inv.id}/accept`, as('ben')).expect(200);
    expect(await names(as('ben', 'ann'))).toEqual(['One']);
    expect((await call('get', '/api/team', as('ann'))).body.data.members.find((m: any) => m.memberId === 'ben')).toMatchObject({ role: 'billing', canBill: true, allProjects: false, departmentIds: [dep] });
  });
  it('an admin invites members and viewers, not more than that', async () => {
    await join('ben', 'ann', { role: 'admin', canBill: true });
    for (const body of [{ role: 'admin' }, { role: 'billing' }, { role: 'member', invoices: true }]) expect((await call('post', '/api/team/invites', as('ben'), { email: 'x@example.com', ...body })).status).toBe(403);
    await call('post', '/api/team/invites', as('ben'), { email: 'x@example.com', role: 'viewer' }).expect(201);
  });
  it('can’t name another organization’s projects or departments', async () => {
    const theirs = await project('ben', 'Private');
    expect((await call('post', '/api/team/invites', as('ann'), { email: 'x@example.com', allProjects: false, projectIds: [theirs.id] })).status).toBe(422);
    expect((await call('post', '/api/team/invites', as('ann'), { email: 'x@example.com', departmentIds: [theirs.id] })).status).toBe(422);
    expect(await Invitation.countDocuments()).toBe(0);
  });
  it('someone can be in two, and answers each invitation separately', async () => {
    await project('dan', 'Dan’s own');
    for (const o of ['ann', 'ben']) await call('post', '/api/team/invites', as(o), { email: 'dan@example.com' }).expect(201);
    const waiting = (await call('get', '/api/me', as('dan'))).body.data.invitations;
    expect(waiting).toHaveLength(2);
    const first = waiting[0].organization.toLowerCase();
    await call('post', `/api/team/invites/${waiting[0].id}/accept`, as('dan')).expect(200);
    expect((await call('get', '/api/me', as('dan', first))).body.data.invitations).toHaveLength(1); // still offered while in another
    await call('post', `/api/team/invites/${waiting[1].id}/accept`, as('dan', first)).expect(200);
    expect((await call('get', '/api/me', as('dan'))).body.data).toMatchObject({ ownerId: 'dan' });
    expect(await Membership.countDocuments({ memberId: 'dan' })).toBe(2);
    await call('post', '/api/team/leave', as('dan', 'ben')).expect(204);
    expect((await Membership.find({ memberId: 'dan' })).map((m) => m.ownerId)).toEqual(['ann']);
    await call('post', '/api/team/leave', as('dan')).expect(409); // their own
  });
});

describe('departments', () => {
  it('give access to their projects, and the same people are told', async () => {
    const a = await project('ann', 'One'), b = await project('ann', 'Two'), c = await project('ann', 'Three');
    await join('ben', 'ann', { allProjects: false, projectIds: [a.id] }); await join('cat', 'ann', { allProjects: false }); await join('dan', 'ann', { role: 'admin' });
    const id = (await call('post', '/api/team/departments', as('dan'), { name: 'Marketing', memberIds: ['ben'], projectIds: [b.id] }).expect(201)).body.data._id;
    expect([await names(as('ben')), await names(as('cat')), await names(as('dan'))]).toEqual([['One', 'Two'], [], ['One', 'Three', 'Two']]);
    expect((await call('get', `/api/projects/${c.id}`, as('ben'))).status).toBe(404);
    for (const p of [a, b, c]) await pushToTeam('ann', { title: p.name }, undefined, { projectId: p.id });
    expect((await Notification.find({ clerkUserId: 'ben' })).map((n) => n.title).sort()).toEqual(['One', 'Two']);
    expect(await Notification.countDocuments({ clerkUserId: 'cat' })).toBe(0);
    await call('patch', `/api/team/departments/${id}`, as('ann'), { allProjects: true, memberIds: ['ben', 'cat'] }).expect(200);
    expect(await names(as('cat'))).toEqual(['One', 'Three', 'Two']);
    await call('delete', `/api/team/departments/${id}`, as('ann')).expect(204);
    expect([await names(as('ben')), await names(as('cat'))]).toEqual([['One'], []]);
    expect(await Project.countDocuments()).toBe(3); expect(await Membership.countDocuments()).toBe(3);
  });
  it('hold only the organization’s own people and projects, and are left on leaving', async () => {
    await join('ben', 'ann'); const theirs = await project('cat', 'Private');
    expect((await call('post', '/api/team/departments', as('ann'), { name: 'X', memberIds: ['cat'] })).status).toBe(422);
    expect((await call('post', '/api/team/departments', as('ann'), { name: 'X', projectIds: [theirs.id] })).status).toBe(422);
    const id = (await call('post', '/api/team/departments', as('ann'), { name: 'X', memberIds: ['ben'] }).expect(201)).body.data._id;
    expect((await call('post', '/api/team/departments', as('ann'), { name: 'x' })).status).toBe(409);
    expect((await call('patch', `/api/team/departments/${id}`, as('cat'), { name: 'Y' })).status).toBe(404);
    expect((await call('patch', `/api/team/departments/${id}`, as('ben'), { name: 'Y' })).status).toBe(403);
    await call('delete', '/api/team/members/ben', as('ann')).expect(204);
    expect((await Organization.findOne({ accountId: 'ann' }))!.departments[0]!.memberIds).toEqual([]);
  });
});

describe('the profile', () => {
  it('is edited by the owner and admins, named everywhere, and sends invoices to the billing contact', async () => {
    await join('ben', 'ann', { role: 'admin' }); await join('cat', 'ann');
    await Onboarding.create({ clerkUserId: 'ann', answers: { org: 'Old Name' } });
    expect((await call('get', '/api/team', as('cat'))).body.data.organization.name).toBe('Old Name');
    const r = await call('patch', '/api/team/organization', as('ben'), { name: 'Acme Ltd', website: 'acme.com', address: '1 Hope Road' }).expect(200);
    expect(r.body.data).toMatchObject({ name: 'Acme Ltd', website: 'https://acme.com', address: '1 Hope Road' });
    await call('patch', '/api/team/organization', as('cat'), { name: 'Hacked' }).expect(403);
    await call('patch', '/api/team/organization', as('ben'), { billingEmail: 'ben@evil.test' }).expect(403); // can't see invoices, so can't send them elsewhere
    for (const bad of [{ website: 'javascript:alert(1)' }, { website: 'nope' }, { billingEmail: 'nope' }, { name: '' }, { ownerPerson: 'ben' }]) expect([bad, (await call('patch', '/api/team/organization', as('ann'), bad)).status]).toEqual([bad, 422]);
    await call('patch', '/api/team/organization', as('ann'), { billingName: 'Accounts', billingEmail: 'accounts@acme.com' }).expect(200);
    await emailTeam({ ownerId: 'ann', template: 'overdue', data: {}, dedupeKey: 'k1', billing: true });
    await emailTeam({ ownerId: 'ann', template: 'status', data: {}, dedupeKey: 'k2' });
    expect(mail.filter((m) => m.to === 'accounts@acme.com').map((m) => m.template)).toEqual(['overdue']);
    expect((await call('get', '/api/staff/clients/ann/team', staff)).body.data).toMatchObject({ organization: 'Acme Ltd', profile: { billingEmail: 'accounts@acme.com' }, owner: { userId: 'ann' } });
  });
  it('takes a small picture from its own folder as the logo', async () => {
    const { folder } = (await call('post', '/api/team/organization/logo/sign', as('ann')).expect(200)).body.data;
    expect(folder).not.toContain('ann');
    await call('put', '/api/team/organization/logo', as('ann'), { publicId: 'clients/ben/secret' }).expect(403);
    await call('put', '/api/team/organization/logo', as('ann'), { publicId: `${folder}/big` }).expect(413);
    expect((await call('put', '/api/team/organization/logo', as('ann'), { publicId: `${folder}/a` }).expect(200)).body.data.logoUrl).toContain(`/${folder}/a`);
    await call('delete', '/api/team/organization/logo', as('ann')).expect(204);
    expect((await call('get', '/api/team', as('ann'))).body.data.organization.logoUrl).toBeUndefined();
  });
});

describe('handing over, closing, banning', () => {
  it('goes to someone with their own work, without mixing the two', async () => {
    await project('ann', 'Ann site'); await project('ben', 'Ben site'); await invoice('ann', 'HX-1'); await join('ben', 'ann'); await join('cat', 'ann');
    await FileAsset.create({ clerkUserId: 'ann', uploadedBy: 'ann', name: 'a.pdf', publicId: 'x', resourceType: 'raw', bytes: 1 });
    const id = (await call('post', '/api/team/transfer', as('ann'), { memberId: 'ben' }).expect(200)).body.data.ownerId;
    expect(id).toMatch(/^org_/);
    expect([await names(as('ben')), await names(as('ben', id)), await names(as('ann', id)), await names(as('cat', id))]).toEqual([['Ben site'], ['Ann site'], ['Ann site'], ['Ann site']]);
    expect((await call('get', '/api/me', as('ben', id))).body.data).toMatchObject({ orgRole: 'owner' });
    expect((await call('get', '/api/me', as('ann'))).body.data).toMatchObject({ ownerId: id, orgRole: 'member', invoices: true });
    expect([(await Invoice.findOne())!.clerkUserId, (await FileAsset.findOne())!.clerkUserId, (await Organization.findOne({ accountId: id }))!.name]).toEqual([id, id, 'Ann']);
    // And back: now it only gets a new owner.
    expect((await call('post', '/api/team/transfer', as('ben', id), { memberId: 'ann' }).expect(200)).body.data.ownerId).toBe(id);
    expect([await names(as('ann', id)), (await Membership.find({ ownerId: id })).map((m) => m.memberId).sort()]).toEqual([['Ann site'], ['ben', 'cat']]);
    await call('post', '/api/team/transfer', as('ben', id), { memberId: 'cat' }).expect(403);
  });
  it('a login can’t be closed while another organization of theirs is in use', async () => {
    const second = await start('ann', 'Second Ltd'); await join('ben', second); await project(second, 'Site');
    expect(await blockers('ann')).toEqual([{ kind: 'project', count: 1, names: ['Site (Second Ltd)'] }, { kind: 'team', count: 1, names: ['ben@example.com (Second Ltd)'] }]);
    expect((await call('post', '/api/me/closure', as('ann'), { password: 'right-pass' })).status).toBe(409);
  });
  it('a deleted login clears every organization they had', async () => {
    const second = await start('ann', 'Second Ltd'); await Organization.updateOne({ accountId: second }, { billingEmail: 'x@acme.com', address: 'here' });
    await join('ann', 'ben'); await Organization.create({ accountId: 'ben', ownerPerson: 'ben', departments: [{ name: 'A', memberIds: ['ann', 'cat'] }] });
    await forgetUser('ann');
    const o = (await Organization.findOne({ accountId: second }).lean())!;
    expect([o.name, o.billingEmail, o.address]).toEqual(['Second Ltd', undefined, undefined]);
    expect((await Organization.findOne({ accountId: 'ben' }))!.departments[0]!.memberIds).toEqual(['cat']);
    expect(await Membership.countDocuments()).toBe(0);
  });
  it('banning closes only what it should', async () => {
    const second = await start('ann', 'Second Ltd'); await join('ben', second); await join('ben', 'cat'); await project('cat', 'Cat site');
    await call('put', `/api/staff/clients/${second}/ban`, staff, {}).expect(201);
    expect((await call('get', '/api/projects', as('ben', second))).body.error.code).toBe('account_banned');
    expect(await names(as('ben', 'cat'))).toEqual(['Cat site']);
    await call('get', '/api/projects', as('ann')).expect(200); // the owner's other one stays open
    expect((await call('get', '/api/me', as('ben', second))).body.data).toMatchObject({ ban: { whole: true }, organizations: expect.arrayContaining([expect.objectContaining({ id: 'cat' })]) });
    mail.length = 0; await emailTeam({ ownerId: second, template: 'status', data: {}, dedupeKey: 'b' }); expect(mail).toEqual([]);
    await Ban.deleteMany({}); await call('put', '/api/staff/clients/ann/ban', staff, {}).expect(201);
    expect((await call('get', '/api/projects', as('ben', second))).status).toBe(403); // a banned person's organizations close with them
    await call('get', '/api/projects', as('ben', 'cat')).expect(200);
  });
  it('an empty extra one can be removed, nothing else', async () => {
    const second = await start('ann', 'Second Ltd');
    await call('delete', '/api/team/organization', as('ann')).expect(409);
    const p = await project(second, 'Site'); await call('delete', '/api/team/organization', as('ann', second)).expect(409);
    await p.deleteOne(); await call('delete', '/api/team/organization', as('ann', second)).expect(204);
    expect((await call('get', '/api/me', as('ann'))).body.data.organizations).toHaveLength(1);
  });
});

describe('the rest', () => {
  it('a copy of the data holds only the open organization', async () => {
    const second = await start('ann', 'Second Ltd'); await project('ann', 'First site'); await project(second, 'Second site');
    const page = (await call('get', '/api/me/export', as('ann', second)).expect(200)).text;
    expect(page).toContain('Second site'); expect(page).toContain('Second Ltd'); expect(page).not.toContain('First site');
  });
  it('someone who can only look asks for prices as themselves', async () => {
    await project('ann', 'Site'); await join('ben', 'ann', { role: 'viewer' });
    await call('post', '/api/quotes', as('ben'), { name: 'Ben', email: 'ben@example.com', consent: true, tierId: 'starter', items: [] }).expect(201);
    expect((await Quote.findOne())!.clerkUserId).toBe('ben');
    expect(await Organization.exists({ accountId: 'ben' })).toBeTruthy();
  });
  it('records we had for someone in an organization are moved by staff, and stay apart', async () => {
    await join('ben', 'ann'); const c = await Client.create({ name: 'Ben', email: 'ben@example.com', createdBy: 'boss' }); await project(`local_${c.id}`, 'Old site');
    await call('get', '/api/me', as('ben')).expect(200);
    expect(await Project.countDocuments({ clerkUserId: 'ben' })).toBe(0); // never on its own
    await call('post', `/api/staff/clients/local_${c.id}/link`, staff, { clerkUserId: 'ben' }).expect(200);
    expect([await names(as('ben', 'ben')), await names(as('ben', 'ann'))]).toEqual([['Old site'], []]);
  });
  it('the change to the database can be run twice on old data', async () => {
    const col = Membership.collection;
    await col.dropIndexes(); await col.createIndex({ memberId: 1 }, { unique: true });
    await join('ben', 'ann'); await Invitation.collection.insertOne({ ownerId: 'cat', email: 'ben@example.com', invitedBy: 'cat', status: 'blocked', answeredAt: new Date(), createdAt: new Date() } as never);
    await expect(join('ben', 'cat')).rejects.toMatchObject({ code: 11000 });
    await prepareOrganizations(); await prepareOrganizations();
    await join('ben', 'cat'); await expect(join('ben', 'cat')).rejects.toMatchObject({ code: 11000 });
    const inv = (await Invitation.findOne().lean())!; expect([inv.status, inv.answeredAt]).toEqual(['pending', undefined]);
  });
});
