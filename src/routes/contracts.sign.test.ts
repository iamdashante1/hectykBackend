import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
// Storage stand-in: the "file bytes" hash is whatever the test says the stored file currently is.
const storage = vi.hoisted(() => ({ hash: 'a'.repeat(64) }));
vi.mock('../services/fileBytes.js', () => ({
  hashStoredFile: async () => storage.hash,
  privateFileUrl: () => 'https://res.cloudinary.example/private/contract.pdf',
}));

let mongod: MongoMemoryServer;
let app: import('express').Express;
let Contract: typeof import('../models/Admin.js').Contract;
let FileAsset: typeof import('../models/FileAsset.js').FileAsset;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  Object.assign(process.env, { PORTAL_ENABLED: 'false', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
  ({ Contract } = await import('../models/Admin.js'));
  ({ FileAsset } = await import('../models/FileAsset.js'));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(() => { storage.hash = 'a'.repeat(64); });

const admin = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const team = { 'x-test-user': 'staff_2', 'x-test-role': 'team' };
const alice = { 'x-test-user': 'user_alice' };
const signer = { signerName: 'Alice Ames', signerEmail: 'alice@example.com' };

async function draft(clientId = 'user_alice') {
  const f = await FileAsset.create({ clerkUserId: clientId, uploadedBy: 'staff_1', name: 'agreement.pdf', publicId: `hectyk/clients/${clientId}/${new mongoose.Types.ObjectId()}`, resourceType: 'raw', format: 'pdf', bytes: 1000 });
  const c = await request(app).post('/api/staff/contracts').set(admin).send({ clientId, title: 'Website agreement', fileId: f.id });
  return c.body.data._id as string;
}
async function sent() {
  const id = await draft();
  const r = await request(app).post(`/api/staff/contracts/${id}/send`).set(team).send(signer);
  expect(r.status).toBe(200);
  return { id, path: new URL(r.body.data.signUrl).pathname, body: r.body };
}
const sign = (path: string, form: Record<string, string> = { typedName: 'Alice Ames', agree: 'yes' }) =>
  request(app).post(path).type('form').set('User-Agent', 'TestBrowser/1.0').send(form);

describe('contract signing', () => {
  it('only staff can send', async () => {
    const id = await draft();
    expect((await request(app).post(`/api/staff/contracts/${id}/send`).set(alice).send(signer)).status).toBe(403);
    expect((await request(app).post(`/api/staff/contracts/${id}/send`).send(signer)).status).toBe(401);
  });

  it('refuses to send without a file or with another client’s file', async () => {
    const bare = await request(app).post('/api/staff/contracts').set(admin).send({ clientId: 'user_alice', title: 'No file' });
    const r = await request(app).post(`/api/staff/contracts/${bare.body.data._id}/send`).set(admin).send(signer);
    expect(r.status).toBe(422); expect(r.body.error.code).toBe('contract_file_missing');
    const f = await FileAsset.create({ clerkUserId: 'user_bob', uploadedBy: 'staff_1', name: 'x.pdf', publicId: 'hectyk/clients/user_bob/x', resourceType: 'raw', bytes: 1 });
    const wrong = await request(app).post('/api/staff/contracts').set(admin).send({ clientId: 'user_alice', title: 'Wrong file', fileId: f.id });
    expect((await request(app).post(`/api/staff/contracts/${wrong.body.data._id}/send`).set(admin).send(signer)).body.error.code).toBe('contract_file_mismatch');
  });

  it('sends: stores the hash and signer, returns the link, never exposes the token hash', async () => {
    const { id, body } = await sent();
    expect(body.data.signUrl).toMatch(/^https:\/\/api\.example\.com\/api\/sign\/[A-Za-z0-9_-]{43}$/);
    expect(body.data.contract.status).toBe('sent');
    expect(body.data.contract.documentHash).toBe('a'.repeat(64));
    expect(body.data.contract.signTokenHash).toBeUndefined();
    const got = await request(app).get(`/api/staff/contracts/${id}`).set(admin);
    expect(got.body.data.signer).toEqual({ name: 'Alice Ames', email: 'alice@example.com' });
    expect(got.body.data.signTokenHash).toBeUndefined();
  });

  it('the page shows the contract and records the first view', async () => {
    const { id, path } = await sent();
    const page = await request(app).get(path);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Website agreement');
    expect(page.text).toContain('name="typedName"');
    expect((await Contract.findById(id))!.viewedAt).toBeTruthy();
  });

  it('signs once, records the evidence, and the link stops working', async () => {
    const { id, path } = await sent();
    const r = await sign(path);
    expect(r.status).toBe(200);
    expect(r.text).toContain('Signed. Thank you.');
    const c = (await Contract.findById(id))!;
    expect(c.status).toBe('signed');
    expect(c.signature?.typedName).toBe('Alice Ames');
    expect(c.signature?.documentHash).toBe('a'.repeat(64));
    expect(c.signature?.userAgent).toBe('TestBrowser/1.0');
    expect(c.signTokenHash).toBeUndefined();
    expect((await request(app).get(path)).status).toBe(404);
    expect((await sign(path)).status).toBe(404);
    const trail = (await request(app).get(`/api/staff/audit?entityId=${id}`).set(admin)).body.data as { action: string; actorId: string }[];
    expect(trail.find((a) => a.action === 'contract.sign')?.actorId).toBe('client:alice@example.com');
  });

  it('refuses a signature when the stored file changed after sending', async () => {
    const { id, path } = await sent();
    storage.hash = 'b'.repeat(64);
    const r = await sign(path);
    expect(r.status).toBe(409);
    expect((await Contract.findById(id))!.status).toBe('sent');
    // The page says we've been told, so we are.
    const { Notification } = await import('../models/Desk.js');
    expect(await Notification.countDocuments({ clerkUserId: 'staff', url: `/(app)/contract/${id}`, title: 'A contract can’t be signed' })).toBe(1);
  });

  it('requires the typed name and the consent box', async () => {
    const { path } = await sent();
    expect((await sign(path, { typedName: 'Alice Ames' })).status).toBe(422);
    expect((await sign(path, { agree: 'yes' })).status).toBe(422);
  });

  it('rejects junk, unknown and expired tokens', async () => {
    expect((await request(app).get('/api/sign/not-a-token')).status).toBe(404);
    expect((await request(app).get(`/api/sign/${'x'.repeat(43)}`)).status).toBe(404);
    const { id, path } = await sent();
    await Contract.updateOne({ _id: id }, { signTokenExpiresAt: new Date(Date.now() - 1000) });
    expect((await request(app).get(path)).status).toBe(404);
    expect((await sign(path)).status).toBe(404);
  });

  it('resend replaces the link: the old one stops working', async () => {
    const { id, path } = await sent();
    const r = await request(app).post(`/api/staff/contracts/${id}/resend`).set(admin);
    expect(r.status).toBe(200);
    const fresh = new URL(r.body.data.signUrl).pathname;
    expect(fresh).not.toBe(path);
    expect((await request(app).get(path)).status).toBe(404);
    expect((await request(app).get(fresh)).status).toBe(200);
  });

  it('locks the document once sent, and voiding kills the link', async () => {
    const { id, path } = await sent();
    const f = await FileAsset.create({ clerkUserId: 'user_alice', uploadedBy: 'staff_1', name: 'v2.pdf', publicId: 'hectyk/clients/user_alice/v2', resourceType: 'raw', bytes: 1 });
    const edit = await request(app).patch(`/api/staff/contracts/${id}`).set(admin).send({ fileId: f.id });
    expect(edit.status).toBe(409); expect(edit.body.error.code).toBe('contract_locked');
    expect((await request(app).patch(`/api/staff/contracts/${id}`).set(admin).send({ title: 'New title' })).status).toBe(409);
    expect((await request(app).patch(`/api/staff/contracts/${id}`).set(admin).send({ status: 'void' })).status).toBe(200);
    expect((await request(app).get(path)).status).toBe(404);
  });

  it('only an admin can mark a contract signed by hand', async () => {
    const { id } = await sent();
    expect((await request(app).patch(`/api/staff/contracts/${id}`).set(team).send({ status: 'signed' })).status).toBe(403);
    expect((await request(app).patch(`/api/staff/contracts/${id}`).set(admin).send({ status: 'signed' })).status).toBe(200);
  });

  it('a second send is refused', async () => {
    const { id } = await sent();
    expect((await request(app).post(`/api/staff/contracts/${id}/send`).set(admin).send(signer)).status).toBe(409);
  });
});

describe('contract signing without API_PUBLIC_URL', () => {
  it('is refused honestly', async () => {
    const id = await draft();
    const { env } = await import('../config/env.js');
    const was = env.API_PUBLIC_URL;
    (env as { API_PUBLIC_URL?: string }).API_PUBLIC_URL = undefined;
    try {
      const r = await request(app).post(`/api/staff/contracts/${id}/send`).set(admin).send(signer);
      expect(r.status).toBe(503); expect(r.body.error.code).toBe('signing_unconfigured');
    } finally { (env as { API_PUBLIC_URL?: string }).API_PUBLIC_URL = was; }
  });
});
