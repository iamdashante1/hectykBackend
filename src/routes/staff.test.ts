import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  return {
    clerkConfigured: true,
    forgetRole: vi.fn(),
    authenticate: (_q: unknown, _s: unknown, next: () => void) => next(),
    optionalAuth: (_q: unknown, _s: unknown, next: () => void) => next(),
    requireAuth: (req: any, _s: unknown, next: (e?: unknown) => void) => {
      const id = req.header('x-test-user');
      if (!id) return next(unauthorized());
      req.principal = { clerkUserId: id, role: req.header('x-test-role') ?? 'client' };
      next();
    },
    ownerOrStaff: (_q: unknown, _s: unknown, next: () => void) => next(),
    canSeeInvoices: () => true,
    requireRole: (...roles: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) =>
      roles.includes(req.principal?.role) ? next() : next(forbidden()),
  };
});

// A tiny stand-in for Clerk's users and invitations.
type U = { id: string; email: string; role: 'admin' | 'team' | null };
const users: U[] = [];
const invites: { id: string; email: string; role: 'admin' | 'team' }[] = [];
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {},
  isOnboarded: async (id: string) => id === 'user_onboarded_elsewhere',
  getUserEmail: async () => null, describeUsers: async () => ({}), searchUsers: async () => [], inviteUser: async () => 'sent',
  listStaff: async () => [
    ...users.filter((u) => u.role).map((u) => ({ id: u.id, name: '', email: u.email, role: u.role })),
    ...invites.map((i) => ({ id: i.id, name: '', email: i.email, role: i.role, pending: true })),
  ],
  findUserByEmail: async (email: string) => { const u = users.find((x) => x.email === email); return u ? { id: u.id, role: u.role, summary: { id: u.id, name: '', email: u.email } } : null; },
  setStaffRole: async (id: string, role: U['role']) => { const u = users.find((x) => x.id === id)!; u.role = role; return { id, name: '', email: u.email }; },
  inviteStaff: async (email: string, role: 'admin' | 'team') => { const id = `inv_${invites.length + 1}`; invites.push({ id, email, role }); return id; },
  revokeStaffInvitation: async (id: string) => { invites.splice(invites.findIndex((i) => i.id === id), 1); },
}));

let mongod: MongoMemoryServer;
let app: import('express').Express;
let forgetRole: ReturnType<typeof vi.fn>;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  forgetRole = (await import('../middleware/auth.js')).forgetRole as never;
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(() => {
  users.splice(0, users.length, { id: 'user_owner', email: 'owner@hectyk.test', role: 'admin' }, { id: 'user_client', email: 'client@example.com', role: null });
  invites.splice(0); forgetRole.mockClear();
});

const owner = { 'x-test-user': 'user_owner', 'x-test-role': 'admin' };
const team = { 'x-test-user': 'user_t', 'x-test-role': 'team' };

describe('managing admins', () => {
  it('is for admins only', async () => {
    expect((await request(app).get('/api/staff/admins')).status).toBe(401);
    expect((await request(app).get('/api/staff/admins').set(team)).status).toBe(403);
    expect((await request(app).post('/api/staff/admins').set(team).send({ email: 'x@y.com' })).status).toBe(403);
    expect((await request(app).get('/api/staff/admins').set({ 'x-test-user': 'user_client' })).status).toBe(403);
  });

  it('lists who has access and marks the caller', async () => {
    const r = await request(app).get('/api/staff/admins').set(owner);
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual([expect.objectContaining({ id: 'user_owner', role: 'admin', isMe: true })]);
  });

  it('makes an existing account an admin at once, and clears its cached role', async () => {
    const r = await request(app).post('/api/staff/admins').set(owner).send({ email: ' Client@Example.com ' });
    expect(r.status).toBe(201);
    expect(r.body.meta.result).toBe('granted');
    expect(users.find((u) => u.id === 'user_client')!.role).toBe('admin');
    expect(forgetRole).toHaveBeenCalledWith('user_client');
    expect((await request(app).post('/api/staff/admins').set(owner).send({ email: 'client@example.com' })).body.error.code).toBe('unchanged');
  });

  it('invites someone without an account, with the role attached, and can cancel it', async () => {
    const r = await request(app).post('/api/staff/admins').set(owner).send({ email: 'new@hectyk.test', role: 'team' });
    expect(r.body.meta.result).toBe('invited');
    expect(invites).toEqual([{ id: 'inv_1', email: 'new@hectyk.test', role: 'team' }]);
    expect((await request(app).get('/api/staff/admins').set(owner)).body.data).toContainEqual(expect.objectContaining({ id: 'inv_1', pending: true }));
    expect((await request(app).delete('/api/staff/admins/inv_1').set(owner)).status).toBe(204);
    expect(invites).toHaveLength(0);
  });

  it('switches between admin and team, and removes access', async () => {
    await request(app).post('/api/staff/admins').set(owner).send({ email: 'client@example.com' });
    expect((await request(app).patch('/api/staff/admins/user_client').set(owner).send({ role: 'team' })).status).toBe(200);
    expect(users.find((u) => u.id === 'user_client')!.role).toBe('team');
    expect((await request(app).delete('/api/staff/admins/user_client').set(owner)).status).toBe(204);
    expect(users.find((u) => u.id === 'user_client')!.role).toBeNull();
  });

  it('never lets you lock yourself out, or leave the studio without an admin', async () => {
    expect((await request(app).delete('/api/staff/admins/user_owner').set(owner)).body.error.code).toBe('self');
    expect((await request(app).patch('/api/staff/admins/user_owner').set(owner).send({ role: 'team' })).body.error.code).toBe('self');
    expect((await request(app).post('/api/staff/admins').set(owner).send({ email: 'owner@hectyk.test', role: 'team' })).body.error.code).toBe('self');
    // A second admin can't demote the only other admin once they're the last one either.
    users.push({ id: 'user_two', email: 'two@hectyk.test', role: 'admin' });
    const two = { 'x-test-user': 'user_two', 'x-test-role': 'admin' };
    users.find((u) => u.id === 'user_two')!.role = 'admin';
    users.find((u) => u.id === 'user_owner')!.role = 'admin';
    expect((await request(app).delete('/api/staff/admins/user_owner').set(two)).status).toBe(204); // two admins: fine
    users.find((u) => u.id === 'user_owner')!.role = 'team';
    users.find((u) => u.id === 'user_two')!.role = 'admin';
    expect((await request(app).delete('/api/staff/admins/user_two').set({ 'x-test-user': 'user_x', 'x-test-role': 'admin' })).body.error.code).toBe('last_admin');
  });

  it('rejects bad input', async () => {
    expect((await request(app).post('/api/staff/admins').set(owner).send({ email: 'nope' })).status).toBe(422);
    expect((await request(app).post('/api/staff/admins').set(owner).send({ email: 'a@b.com', role: 'owner' })).status).toBe(422);
    expect((await request(app).delete('/api/staff/admins/not-an-id').set(owner)).status).toBe(404);
    expect((await request(app).delete('/api/staff/admins/user_ghost').set(owner)).status).toBe(404);
  });
});

describe('phones of people who leave the studio', () => {
  it('stop getting team alerts, while everyone else’s stay', async () => {
    const { DeviceToken } = await import('../models/Admin.js');
    users.push({ id: 'user_gone', email: 'gone@hectyk.test', role: 'team' });
    await DeviceToken.create(['user_gone', 'user_owner'].map((id) => ({ token: `ExponentPushToken[${id}-0000]`, platform: 'android' as const, clerkUserId: id, staff: true })));
    await request(app).delete('/api/staff/admins/user_gone').set(owner).expect(204);
    expect((await DeviceToken.find().lean()).map((d) => d.clerkUserId)).toEqual(['user_owner']);
  });
});
