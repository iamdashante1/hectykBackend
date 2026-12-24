import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Clients who sign up after we started working with them (services/projectClaims.ts).
vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  const pass = (_q: unknown, _s: unknown, next: () => void) => next();
  return {
    clerkConfigured: false, forgetRole: () => {}, authenticate: pass, optionalAuth: pass, ownerOrStaff: pass, canSeeInvoices: () => true,
    requireAuth: (req: any, _s: unknown, next: (e?: unknown) => void) => { const id = req.header('x-id'); if (!id) return next(unauthorized()); req.principal = { clerkUserId: id, role: req.header('x-role') ?? 'client', orgRole: req.header('x-org') ?? 'owner', ...(req.header('x-org') ? { ownerId: 'user_boss' } : {}) }; next(); },
    requireRole: (...r: string[]) => (req: any, _s: unknown, next: (e?: unknown) => void) => (r.includes(req.principal?.role) ? next() : next(forbidden())),
  };
});
vi.mock('../services/identity.js', async (orig) => ({ ...(await orig<object>()), getUserEmail: async (id: string) => `${id}@x.co` }));
vi.mock('@clerk/express', async (orig) => ({ ...(await orig<object>()), getAuth: () => ({ userId: null }) }));

const sent: { to: string; subject: string; html: string; text: string }[] = [];
vi.mock('../services/email.js', async () => {
  const { renderEmail } = await import('../email/templates.js');
  return {
    teamAddress: () => 'team@app.test', deliver: async () => ({ status: 'accepted', providerId: 'x' }),
    sendTemplate: async (o: { to: string; template: string; data: Record<string, string> }) => { sent.push({ to: o.to, ...renderEmail(o.template, o.data, { defaults: { privacy_url: 'https://app.test/p', team_email: 'team@app.test' }, allowHttp: true }) }); return { status: 'accepted', providerId: 'x' }; },
  };
});

let mongod: MongoMemoryServer; let app: import('express').Express;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  Object.assign(process.env, { MONGODB_URI: mongod.getUri(), PORTAL_ENABLED: 'true' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const staff = { 'x-id': 'user_admin', 'x-role': 'admin' };
const claim = (id: string, code: string, extra = {}) => request(app).post('/api/projects/claim').set({ 'x-id': id, ...extra }).send({ code });
async function client(name: string) {
  const id = (await request(app).post('/api/staff/clients').set(staff).send({ name, email: `${name}@x.co` })).body.data.id as string;
  const p = (await request(app).post('/api/projects').set(staff).send({ clerkUserId: id, name: `${name} site` })).body.data;
  const list = (await request(app).get(`/api/projects?clientId=${id}`).set(staff)).body.data;
  return { id, projectId: p._id as string, code: list[0].code as string };
}

describe('joining with a project ID', () => {
  it('brings over everything, once, and skips onboarding', async () => {
    const c = await client('ann');
    expect(c.code).toMatch(/^HK-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect((await request(app).get(`/api/projects/${c.projectId}`).set(staff)).body.data.code).toBe(c.code); // stays the same
    const { Invoice } = await import('../models/Invoice.js'); const { Retainer } = await import('../models/Retainer.js'); const { ClientNote } = await import('../models/Admin.js');
    await Invoice.collection.insertOne({ clerkUserId: c.id, number: 'HX-1', status: 'issued' }); await Retainer.collection.insertOne({ clientId: c.id }); await ClientNote.collection.insertOne({ clientId: c.id });
    await client('other');

    expect((await request(app).get('/api/me').set({ 'x-id': 'user_ann' })).body.data.onboarding).toBe('none');
    const typed = ` ${c.code.toLowerCase().replace(/-/g, ' ')} `;
    const r = await claim('user_ann', typed);
    expect([r.status, r.body.data]).toEqual([200, { projectId: c.projectId, name: 'ann site' }]);
    const mine = (await request(app).get('/api/projects').set({ 'x-id': 'user_ann' })).body.data;
    expect(mine.map((p: { name: string; code?: string }) => [p.name, p.code])).toEqual([['ann site', undefined]]);
    expect((await request(app).get(`/api/projects/${c.projectId}`).set({ 'x-id': 'user_ann' })).body.data.code).toBeUndefined();
    expect(await Promise.all([Invoice.countDocuments({ clerkUserId: 'user_ann' }), Retainer.countDocuments({ clientId: 'user_ann' }), ClientNote.countDocuments({ clientId: 'user_ann' })])).toEqual([1, 1, 1]);
    expect((await request(app).get('/api/me').set({ 'x-id': 'user_ann' })).body.data.onboarding).toBe('done');

    expect((await claim('user_ann', c.code)).status).toBe(200); // a double tap is fine
    expect((await claim('user_thief', c.code)).body.error.code).toBe('unknown_project');
  });

  it('finishes a move that was cut off, and gives one client to one person', async () => {
    const c = await client('cut'); const { Client } = await import('../models/Admin.js'); const { Project } = await import('../models/Work.js');
    await Client.updateOne({ name: 'cut' }, { linkedTo: 'user_cut' });
    expect((await claim('user_else', c.code)).status).toBe(404);
    expect((await claim('user_cut', c.code)).status).toBe(200);
    expect(await Project.countDocuments({ clerkUserId: 'user_cut' })).toBe(1);
    const race = await client('race');
    expect((await Promise.all([claim('user_r1', race.code), claim('user_r2', race.code)])).map((x) => x.status).sort()).toEqual([200, 404]);
  });

  it('is emailed to the client only, with a working link and nothing about an account they don’t have', async () => {
    const c = await client('mel'); sent.length = 0;
    const send = (id = c.projectId) => request(app).post(`/api/projects/${id}/emails`).set(staff).send({ template: 'project-id' });
    expect((await send()).status).toBe(201);
    expect(sent.map((s) => [s.to, s.subject])).toEqual([['mel@x.co', 'Your project ID for mel site']]);
    for (const body of [sent[0]!.html, sent[0]!.text]) { expect(body).toContain(c.code); expect(body).toContain('/sign-up'); expect(body).not.toMatch(/\{\{|undefined|HK-7Q4M|Coastline|client account|settings/i); }
    expect((await send()).body.error.code).toBe('already_sent');
    const mo = await client('mo'); await claim('user_mo', mo.code);
    expect((await send(mo.projectId)).body.error.code).toBe('has_account');
    const p = await client('mia'); const { Project } = await import('../models/Work.js');
    await Project.updateOne({ _id: p.projectId }, { status: 'pitch', $unset: { code: 1 } });
    expect((await send(p.projectId)).body.error.code).toBe('still_pitch');
  });

  it('refuses pitches, members, staff, nonsense and guessing', async () => {
    const c = await client('pitchy'); const { Project } = await import('../models/Work.js');
    await Project.updateOne({ _id: c.projectId }, { status: 'pitch' });
    expect((await claim('user_p', c.code)).status).toBe(404);
    expect((await claim('user_m', c.code, { 'x-org': 'member' })).status).toBe(403);
    expect((await claim('user_admin', c.code, { 'x-role': 'admin' })).body.error.code).toBe('staff_account');
    expect((await claim('user_e', '')).status).toBe(422);
    const codes: number[] = []; for (let i = 0; i < 11; i++) codes.push((await claim('user_guess', `HK-AAAA-AAA${i % 8 + 2}`)).status);
    expect(codes).toEqual([...Array(10).fill(404), 429]);
  });
});
