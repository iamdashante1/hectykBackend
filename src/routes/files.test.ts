import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

// A fake Cloudinary: only what the routes call. Stored "uploads" are whatever the test puts in `uploaded`.
const uploaded = new Map<string, { bytes: number; format: string }>();
vi.mock('../services/cloudinary.js', () => ({
  cloudinaryConfigured: true,
  clientFolder: (id: string) => `hectyk/clients/${id}`,
  cloudinary: {
    utils: {
      api_sign_request: () => 'sig',
      private_download_url: (id: string, _f: string, o: { type: string; attachment: boolean }) => `https://dl.test/${o.type}/${id}?attachment=${o.attachment}`,
    },
    api: { resource: async (id: string) => { const a = uploaded.get(id); if (!a) throw new Error('nf'); return a; } },
    uploader: { destroy: async (id: string) => { uploaded.delete(id); return { result: 'ok' }; } },
  },
}));

let mongod: MongoMemoryServer;
let app: import('express').Express;
const alice = { 'x-test-user': 'user_alice' };
const bob = { 'x-test-user': 'user_bob' };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

describe('private client files', () => {
  it('requires sign-in', async () => {
    expect((await request(app).post('/api/files/sign')).status).toBe(401);
  });

  it('signs an upload into the caller\'s own authenticated folder', async () => {
    const r = await request(app).post('/api/files/sign').set(alice).send({});
    expect(r.status).toBe(200);
    expect(r.body.data.folder).toBe('hectyk/clients/user_alice');
    expect(r.body.data.type).toBe('authenticated');
    expect(r.body.data.signature).toBe('sig');
  });

  it('a client cannot ask for another client\'s folder', async () => {
    const r = await request(app).post('/api/files/sign?clientId=user_bob').set(alice).send({});
    expect(r.body.data.folder).toBe('hectyk/clients/user_alice');
  });

  it('refuses to register a file outside the caller\'s folder, or one that was never uploaded', async () => {
    uploaded.set('hectyk/clients/user_bob/secret', { bytes: 10, format: 'pdf' });
    const other = await request(app).post('/api/files').set(alice).send({ publicId: 'hectyk/clients/user_bob/secret', resourceType: 'raw', name: 'x.pdf' });
    expect(other.status).toBe(403);
    const missing = await request(app).post('/api/files').set(alice).send({ publicId: 'hectyk/clients/user_alice/never', resourceType: 'raw', name: 'x.pdf' });
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe('upload_not_found');
  });

  it('registers, lists, downloads (short-lived private link) and deletes; others get 404', async () => {
    uploaded.set('hectyk/clients/user_alice/brief', { bytes: 1234, format: 'pdf' });
    const made = await request(app).post('/api/files').set(alice).send({ publicId: 'hectyk/clients/user_alice/brief', resourceType: 'raw', name: 'brief.pdf' });
    expect(made.status).toBe(201);
    const id = made.body.data._id;

    expect((await request(app).get('/api/files').set(alice)).body.data.map((f: { name: string }) => f.name)).toEqual(['brief.pdf']);
    expect((await request(app).get('/api/files').set(bob)).body.data).toEqual([]);

    const dl = await request(app).get(`/api/files/${id}/download`).set(alice);
    expect(dl.status).toBe(200);
    expect(dl.body.data.url).toContain('/authenticated/');
    expect(dl.body.data.expiresInSeconds).toBe(300);
    expect((await request(app).get(`/api/files/${id}/download`).set(bob)).status).toBe(404);
    expect((await request(app).delete(`/api/files/${id}`).set(bob)).status).toBe(404);

    expect((await request(app).delete(`/api/files/${id}`).set(alice)).status).toBe(204);
    expect(uploaded.has('hectyk/clients/user_alice/brief')).toBe(false);
    expect((await request(app).get(`/api/files/${id}/download`).set(alice)).status).toBe(404);
  });

  it('keeps a file that a sent or signed contract depends on', async () => {
    const { Contract } = await import('../models/Admin.js');
    uploaded.set('hectyk/clients/user_alice/deal', { bytes: 10, format: 'pdf' });
    const id = (await request(app).post('/api/files').set(alice).send({ publicId: 'hectyk/clients/user_alice/deal', resourceType: 'raw', name: 'deal.pdf' })).body.data._id;
    const c = await Contract.create({ clientId: 'user_alice', title: 'Deal', fileId: id, status: 'signed' });
    expect((await request(app).delete(`/api/files/${id}`).set(alice)).status).toBe(409);
    expect(uploaded.has('hectyk/clients/user_alice/deal')).toBe(true);
    await Contract.updateOne({ _id: c._id }, { status: 'draft' });
    expect((await request(app).delete(`/api/files/${id}`).set(alice)).status).toBe(204);
  });

  it('removes and rejects an upload over the size limit', async () => {
    uploaded.set('hectyk/clients/user_alice/huge', { bytes: 60 * 1024 * 1024, format: 'zip' });
    const r = await request(app).post('/api/files').set(alice).send({ publicId: 'hectyk/clients/user_alice/huge', resourceType: 'raw', name: 'huge.zip' });
    expect(r.status).toBe(413);
    expect(uploaded.has('hectyk/clients/user_alice/huge')).toBe(false);
  });
});
