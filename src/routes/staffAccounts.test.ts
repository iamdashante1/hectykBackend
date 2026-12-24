import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Admin and team accounts are never clients (services/staffAccounts.ts). Clerk is a stand-in with one admin and two clients.
const roles: Record<string, string | undefined> = { user_admin: 'admin', user_client: undefined, user_busy: undefined };
const user = (id: string) => ({ id, publicMetadata: { role: roles[id] }, unsafeMetadata: {}, firstName: id, lastName: '', hasImage: false, primaryEmailAddressId: 'e', emailAddresses: [{ id: 'e', emailAddress: `${id}@x.co` }] });
vi.mock('@clerk/express', async (orig) => ({
  ...(await orig<object>()), getAuth: () => ({ userId: null }),
  clerkClient: {
    users: {
      getUser: async (id: string) => { if (!(id in roles)) throw new Error('404'); return user(id); },
      getUserList: async (q: { emailAddress?: string[] }) => ({ data: Object.keys(roles).map(user).filter((u) => !q.emailAddress || q.emailAddress.includes(u.emailAddresses[0]!.emailAddress)) }),
      updateUserMetadata: async (id: string, m: { publicMetadata: { role: string } }) => { roles[id] = m.publicMetadata.role; return user(id); },
    },
    invitations: { getInvitationList: async () => ({ data: [] }), createInvitation: async () => ({ id: 'inv_1' }) },
  },
}));
vi.mock('@clerk/express/webhooks', () => ({ verifyWebhook: async (req: any) => JSON.parse(req.body.toString()) }));
vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  const pass = (_q: unknown, _s: unknown, next: () => void) => next();
  return {
    clerkConfigured: true, forgetRole: () => {}, authenticate: pass, optionalAuth: pass, ownerOrStaff: pass, canSeeInvoices: () => true,
    requireAuth: (req: any, _s: unknown, next: (e?: unknown) => void) => { const id = req.header('x-id'); if (!id) return next(unauthorized()); req.principal = { clerkUserId: id, role: roles[id] ?? 'client', orgRole: 'owner' }; next(); },
    requireRole: (...r: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) => (r.includes(req.principal?.role) ? next() : next(forbidden())),
  };
});

let mongod: MongoMemoryServer; let app: import('express').Express;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  Object.assign(process.env, { MONGODB_URI: mongod.getUri(), PORTAL_ENABLED: 'true', CLERK_WEBHOOK_SIGNING_SECRET: 'whsec_test' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
const as = (id: string) => ({ 'x-id': id });
const post = (path: string, body: object, id = 'user_admin') => request(app).post(path).set(as(id)).send(body);

describe('an admin or team account is never a client', () => {
  it('can’t be given client work, by id or by email', async () => {
    const line = [{ description: 'x', quantity: 1, unitAmount: 100 }];
    const tries: [string, object][] = [
      ['/api/projects', { clerkUserId: 'user_admin', name: 'P' }], ['/api/invoices', { clerkUserId: 'user_admin', clientName: 'A', clientEmail: 'a@x.co', lineItems: line }],
      ['/api/meetings/schedule', { clientId: 'user_admin' }], ['/api/quotes/staff', { clientId: 'user_admin' }], ['/api/quotes/staff', { contact: { name: 'A', email: 'user_admin@x.co' } }],
      ['/api/staff/retainers', { clientId: 'user_admin' }], ['/api/staff/contracts', { clientId: 'user_admin', title: 'C' }],
      ['/api/staff/clients', { name: 'A', email: 'User_Admin@x.co' }], ['/api/staff/clients/invite', { email: 'user_admin@x.co' }],
    ];
    for (const [path, body] of tries) { const r = await post(path, body); expect([path, r.status, r.body.error?.code]).toEqual([path, 409, 'staff_account']); }
    expect((await post('/api/projects', { clerkUserId: 'user_busy', name: 'P' })).status).toBe(201);
    expect((await post('/api/staff/clients', { name: 'Ann', email: 'ann@x.co' })).status).toBe(201);
  });

  it('can’t act as a client, or join a client’s team', async () => {
    for (const path of ['/api/projects/requests', '/api/support', '/api/meetings', '/api/onboarding/complete']) expect([path, (await post(path, {})).body.error?.code]).toEqual([path, 'staff_account']);
    expect((await request(app).put('/api/onboarding').set(as('user_admin')).send({ step: 0, answers: {} })).status).toBe(403);
    expect((await post('/api/team/invites', { email: 'user_admin@x.co' }, 'user_busy')).body.error.code).toBe('staff_account');
    expect((await request(app).put('/api/onboarding').set(as('user_client')).send({ step: 0, answers: {} })).status).toBe(200);
  });

  it('stops being a client when given access, unless it has client work', async () => {
    const { Subscriber } = await import('../models/Subscriber.js'); const { Membership } = await import('../models/Team.js');
    await Subscriber.create({ email: 'user_client@x.co', clerkUserId: 'user_client' }, { email: 'reader@x.co' });
    await Membership.create({ ownerId: 'user_busy', memberId: 'user_client', email: 'user_client@x.co' });
    expect((await post('/api/staff/admins', { email: 'user_busy@x.co' })).body.error.code).toBe('has_client_work');
    expect(roles.user_busy).toBeUndefined();
    expect((await post('/api/staff/admins', { email: 'user_client@x.co' })).status).toBe(201);
    expect([await Subscriber.countDocuments(), await Membership.countDocuments()]).toEqual([1, 0]);
  });

  it('does the same when the role is set in Clerk itself', async () => {
    const { Subscriber } = await import('../models/Subscriber.js');
    await Subscriber.create({ email: 'user_admin@x.co', clerkUserId: 'user_admin' });
    const hook = (role?: string) => request(app).post('/api/webhooks/clerk').set('Content-Type', 'application/json').send(JSON.stringify({ type: 'user.updated', data: { id: 'user_admin', public_metadata: { role }, primary_email_address_id: 'e', email_addresses: [{ id: 'e', email_address: 'user_admin@x.co', verification: { status: 'verified' } }] } }));
    expect((await hook()).status).toBe(204); expect(await Subscriber.countDocuments()).toBe(2);
    expect((await hook('admin')).status).toBe(204); expect(await Subscriber.countDocuments()).toBe(1);
  });
});
