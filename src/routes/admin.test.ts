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
vi.mock('../services/wipay.js', async (orig) => ({
  ...(await orig<object>()),
  createWipayCheckout: async (r: { orderId: string }) => ({ url: `https://wipay.example/checkout/${r.orderId}`, transactionId: `tx-${r.orderId}` }),
}));
vi.mock('../services/identity.js', () => ({
  getUserEmail: async () => 'alice@example.com',
  describeUsers: async (ids: string[]) => Object.fromEntries(ids.filter((id) => id.startsWith('user_')).map((id) => [id, { id, name: id, email: `${id}@example.com` }])),
  searchUsers: async () => [],
  inviteUser: async (email: string) => (email.startsWith('existing') ? 'exists' : 'sent'),
}));

let mongod: MongoMemoryServer;
let app: import('express').Express;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  Object.assign(process.env, { PORTAL_ENABLED: 'false', WIPAY_ACCOUNT_NUMBER: '1234567890', WIPAY_API_KEY: '123', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const team = { 'x-test-user': 'staff_2', 'x-test-role': 'team' };
const alice = { 'x-test-user': 'user_alice' };

const auditFor = async (entityId: string) => (await request(app).get(`/api/staff/audit?entityId=${entityId}`).set(staff)).body.data as { action: string; actorId: string }[];

describe('access', () => {
  it.each([
    ['get', '/api/staff/inquiries'], ['get', '/api/staff/expenses'], ['get', '/api/staff/audit'], ['get', '/api/staff/contracts'],
    ['get', '/api/tasks'], ['get', '/api/staff/reminders'], ['get', '/api/staff/reports/export.csv'],
  ])('refuses clients on %s %s', async (method, path) => {
    expect((await (request(app) as any)[method](path).set(alice)).status).toBe(403);
  });

  it('requires sign-in', async () => {
    expect((await request(app).get('/api/tasks')).status).toBe(401);
  });
});

describe('enquiries', () => {
  it('lists website enquiries as new, then tracks status, notes and conversion', async () => {
    const sent = await request(app).post('/api/inquiries').send({ name: 'Sweet Spot', email: 'orders@sweetspot.example', subject: 'website', message: 'We would like a new website with online ordering please.', consent: true });
    expect(sent.status).toBe(201);
    const list = await request(app).get('/api/staff/inquiries?status=new').set(team);
    expect(list.status).toBe(200);
    const q = list.body.data.find((x: { email: string }) => x.email === 'orders@sweetspot.example');
    expect(q.status).toBe('new');
    expect(q.notification).toBeUndefined(); // email delivery internals stay server-side

    expect((await request(app).post(`/api/staff/inquiries/${q._id}/notes`).set(team).send({ body: 'Called, sending a quote.' })).body.data.notes).toHaveLength(1);
    expect((await request(app).patch(`/api/staff/inquiries/${q._id}`).set(team).send({ status: 'replied' })).body.data.status).toBe('replied');
    expect((await request(app).patch(`/api/staff/inquiries/${q._id}`).set(team).send({ status: 'won' })).status).toBe(422);

    const conv = await request(app).post(`/api/staff/inquiries/${q._id}/convert`).set(team).send({ invite: true });
    expect(conv.status).toBe(200);
    // Portal offline: they become a client without an account rather than getting an invite to nowhere.
    expect(conv.body.meta.invite).toBe('skipped');
    expect(conv.body.meta.clientId).toMatch(/^local_/);
    expect((await request(app).post(`/api/staff/inquiries/${q._id}/convert`).set(team).send({})).status).toBe(409);
    expect((await auditFor(q._id)).map((a) => a.action)).toEqual(expect.arrayContaining(['inquiry.status', 'inquiry.convert']));
  });

  it('alerts the team inbox when an enquiry arrives', async () => {
    const n = await request(app).get('/api/notifications').set(staff);
    expect(n.body.data.some((x: { title: string }) => x.title.startsWith('New enquiry from'))).toBe(true);
    // Clients never see the team inbox.
    const c = await request(app).get('/api/notifications').set(alice);
    expect(c.body.data.some((x: { title: string }) => x.title.startsWith('New enquiry from'))).toBe(false);
  });

  it('refuses portal invites while the portal is offline', async () => {
    const r = await request(app).post('/api/staff/clients/invite').set(staff).send({ email: 'new@client.example' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('portal_offline');
  });
});

describe('client notes and reminders', () => {
  it('logs notes, surfaces due reminders, and clears them when done', async () => {
    const soon = new Date(Date.now() + 2 * 864e5).toISOString();
    const n = await request(app).post('/api/staff/clients/user_alice/notes').set(team).send({ kind: 'call', body: 'Follow up on the logo files.', remindAt: soon });
    expect(n.status).toBe(201);
    expect((await request(app).get('/api/staff/clients/user_alice/notes').set(team)).body.data).toHaveLength(1);
    expect((await request(app).get('/api/staff/reminders').set(team)).body.data.map((x: { _id: string }) => x._id)).toContain(n.body.data._id);
    await request(app).patch(`/api/staff/notes/${n.body.data._id}`).set(team).send({ done: true });
    expect((await request(app).get('/api/staff/reminders').set(team)).body.data.map((x: { _id: string }) => x._id)).not.toContain(n.body.data._id);
    expect((await request(app).post('/api/staff/clients/user_alice/notes').set(team).send({ body: '' })).status).toBe(422);
    expect((await request(app).delete(`/api/staff/notes/${n.body.data._id}`).set(team)).status).toBe(204);
  });
});

describe('expenses and export', () => {
  it('records expenses in minor units and exports them with invoices as CSV', async () => {
    const x = await request(app).post('/api/staff/expenses').set(staff).send({ date: '2026-11-02', amount: 450000, category: 'software', vendor: 'Figma, Inc.' });
    expect(x.status).toBe(201);
    expect((await request(app).post('/api/staff/expenses').set(staff).send({ date: '2026-11-02', amount: -5 })).status).toBe(422);
    expect((await request(app).get('/api/staff/expenses?from=2026-11-01&to=2026-11-30').set(staff)).body.data).toHaveLength(1);
    expect((await request(app).get('/api/staff/expenses?from=2026-12-01').set(staff)).body.data).toHaveLength(0);

    const csv = await request(app).get('/api/staff/reports/export.csv').set(staff);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text.split('\n')[0]).toBe('date,type,reference,party,description,amount,currency,status');
    expect(csv.text).toContain('"Figma, Inc."'); // commas are quoted
    expect(csv.text).toContain('-4500.00');
    expect((await auditFor(x.body.data._id))[0].action).toBe('expense.create');
  });
});

describe('contracts', () => {
  it('moves through draft → sent → signed and refuses invalid jumps', async () => {
    const c = await request(app).post('/api/staff/contracts').set(staff).send({ clientId: 'user_alice', title: 'Website agreement' });
    expect(c.status).toBe(201);
    const id = c.body.data._id;
    expect((await request(app).patch(`/api/staff/contracts/${id}`).set(staff).send({ status: 'signed' })).status).toBe(409);
    expect((await request(app).patch(`/api/staff/contracts/${id}`).set(staff).send({ status: 'sent' })).body.data.sentAt).toBeTruthy();
    expect((await request(app).patch(`/api/staff/contracts/${id}`).set(staff).send({ status: 'signed' })).body.data.signedAt).toBeTruthy();
    expect((await request(app).get('/api/staff/contracts?clientId=user_alice').set(staff)).body.data).toHaveLength(1);
  });
});

describe('tasks', () => {
  it('creates, times, completes and clears fields on a task', async () => {
    const t = await request(app).post('/api/tasks').set(team).send({ title: 'Homepage hero', dueAt: '2026-12-01T10:00:00Z', projectId: 'p1' });
    expect(t.status).toBe(201);
    const id = t.body.data._id;
    expect((await request(app).post(`/api/tasks/${id}/timer/stop`).set(team)).status).toBe(409);
    expect((await request(app).post(`/api/tasks/${id}/timer/start`).set(team)).status).toBe(200);
    expect((await request(app).post(`/api/tasks/${id}/timer/start`).set(team)).status).toBe(409);
    const stopped = await request(app).post(`/api/tasks/${id}/timer/stop`).set(team);
    expect(stopped.body.data.timeEntries[0].minutes).toBeGreaterThanOrEqual(1);

    const cleared = await request(app).patch(`/api/tasks/${id}`).set(team).send({ dueAt: null, done: true });
    expect(cleared.body.data.dueAt).toBeUndefined();
    expect(cleared.body.data.doneAt).toBeTruthy();
    expect((await request(app).get('/api/tasks?open=1').set(team)).body.data.map((x: { _id: string }) => x._id)).not.toContain(id);
    expect((await request(app).get('/api/tasks?projectId=p1').set(team)).body.data).toHaveLength(1);
    expect((await request(app).post('/api/tasks').set(team).send({ title: '' })).status).toBe(422);
    expect((await request(app).get('/api/tasks/not-an-id').set(team)).status).toBe(404);
    expect((await auditFor(id)).map((a) => a.action)).toEqual(expect.arrayContaining(['task.create', 'task.done']));
  });
});

describe('devices', () => {
  it('registers an Expo push token once and lets its owner remove it', async () => {
    const token = 'ExponentPushToken[abcdefghijklmnop]';
    expect((await request(app).post('/api/devices').set(staff).send({ token, platform: 'android' })).body.data.staff).toBe(true);
    expect((await request(app).post('/api/devices').set(staff).send({ token, platform: 'android' })).status).toBe(201); // idempotent
    expect((await request(app).post('/api/devices').set(staff).send({ token: 'nope', platform: 'android' })).status).toBe(422);
    expect((await request(app).delete(`/api/devices/${encodeURIComponent(token)}`).set(staff)).status).toBe(204);
  });
});

describe('draft invoices', () => {
  const draft = { clerkUserId: 'user_alice', clientName: 'Alice', clientEmail: 'alice@example.com', currency: 'JMD', lineItems: [{ description: 'Design', quantity: 1, unitAmount: 100000 }] };

  it('edits a draft, recomputes the total, and refuses edits once issued', async () => {
    const id = (await request(app).post('/api/invoices').set(staff).send(draft)).body.data._id;
    const edited = await request(app).patch(`/api/invoices/${id}`).set(staff).send({ lineItems: [{ description: 'Design', quantity: 2, unitAmount: 100000 }], total: 1 });
    expect(edited.status).toBe(200);
    expect(edited.body.data.total).toBe(200000);
    expect((await request(app).patch(`/api/invoices/${id}`).set(alice).send({ clientName: 'Mallory' })).status).toBe(403);
    await request(app).post(`/api/invoices/${id}/issue`).set(staff);
    expect((await request(app).patch(`/api/invoices/${id}`).set(staff).send({ clientName: 'Late change' })).status).toBe(409);
    expect((await auditFor(id)).map((a) => a.action)).toEqual(expect.arrayContaining(['invoice.create', 'invoice.update', 'invoice.issue']));
  });
});

describe('portal offline: clients without accounts', () => {
  it('reports what is set up', async () => {
    const c = (await request(app).get('/api/staff/config').set(team)).body.data;
    expect(c).toMatchObject({ portal: false, payLinks: true });
    expect((await request(app).get('/api/staff/config').set(alice)).status).toBe(403);
  });

  it('adds, finds, edits and refuses duplicate clients', async () => {
    const c = await request(app).post('/api/staff/clients').set(team).send({ name: 'Ocho Rios Spa', email: 'Hello@OchoSpa.example', phone: '876-555-0100' });
    expect(c.status).toBe(201);
    expect(c.body.data.id).toMatch(/^local_[a-f0-9]{24}$/);
    expect(c.body.data.email).toBe('hello@ochospa.example');
    expect((await request(app).post('/api/staff/clients').set(team).send({ name: 'Dup', email: 'hello@ochospa.example' })).status).toBe(409);
    expect((await request(app).post('/api/staff/clients').set(team).send({ name: '' })).status).toBe(422);
    expect((await request(app).get('/api/staff/clients?q=ocho').set(team)).body.data.map((x: { id: string }) => x.id)).toContain(c.body.data.id);
    expect((await request(app).get(`/api/staff/clients/${c.body.data.id}`).set(team)).body.data.phone).toBe('876-555-0100');
    expect((await request(app).patch(`/api/staff/clients/${c.body.data.id}`).set(team).send({ company: 'Spa Ltd' })).body.data.company).toBe('Spa Ltd');
    expect((await request(app).get('/api/staff/clients/local_nope').set(team)).status).toBe(404);
    expect((await request(app).post('/api/staff/people').set(team).send({ ids: [c.body.data.id] })).body.data[c.body.data.id].name).toBe('Ocho Rios Spa');
  });

  it('runs a private pitch for a client without an account, then links them to their new account', async () => {
    const c = (await request(app).post('/api/staff/clients').set(team).send({ name: 'Treasure Beach Villas' })).body.data;
    const p = await request(app).post('/api/projects').set(team).send({ clerkUserId: c.id, name: 'Villa booking site', status: 'pitch' });
    expect(p.status).toBe(201);
    expect(p.body.data.status).toBe('pitch');
    expect((await request(app).get('/api/notifications').set({ 'x-test-user': c.id })).body.data).toHaveLength(0); // a pitch is private
    await request(app).post('/api/tasks').set(team).send({ title: 'Mock up homepage', clientId: c.id, projectId: p.body.data._id });

    expect((await request(app).post(`/api/staff/clients/${c.id}/link`).set(team).send({ clerkUserId: 'ghost_1' })).status).toBe(422);
    const link = await request(app).post(`/api/staff/clients/${c.id}/link`).set(team).send({ clerkUserId: 'user_villas' });
    expect(link.status).toBe(200);
    expect(link.body.data.records).toBeGreaterThanOrEqual(2);
    expect((await request(app).get('/api/projects?clientId=user_villas').set(team)).body.data[0].name).toBe('Villa booking site');
    expect((await request(app).get('/api/tasks?clientId=user_villas').set(team)).body.data).toHaveLength(1);
    expect((await request(app).post(`/api/staff/clients/${c.id}/link`).set(team).send({ clerkUserId: 'user_villas' })).status).toBe(409);
    expect((await request(app).get('/api/staff/clients').set(team)).body.data.map((x: { id: string }) => x.id)).not.toContain(c.id); // linked ones leave the list
  });
});

describe('pay links', () => {
  const draft = { clerkUserId: 'local_0123456789abcdef01234567', clientName: 'Spa', clientEmail: 'spa@example.com', currency: 'JMD', lineItems: [{ description: 'Deposit', quantity: 1, unitAmount: 275000 }] };

  it('gives staff a signed link that starts a card checkout, and refuses tampered ones', async () => {
    const id = (await request(app).post('/api/invoices').set(staff).send(draft)).body.data._id;
    expect((await request(app).get(`/api/invoices/${id}/pay-link`).set(staff)).status).toBe(409); // still a draft
    await request(app).post(`/api/invoices/${id}/issue`).set(staff);
    expect((await request(app).get(`/api/invoices/${id}/pay-link`).set(alice)).status).toBe(403);
    const url = new URL((await request(app).get(`/api/invoices/${id}/pay-link`).set(staff)).body.data.url);
    expect(url.origin).toBe('https://api.example.com');

    const bad = await request(app).get(`/api/pay/${id}?t=forged`);
    expect(bad.status).toBe(404);
    expect(bad.headers['content-type']).toMatch(/text\/html/);
    const other = (await request(app).post('/api/invoices').set(staff).send(draft)).body.data._id;
    expect((await request(app).get(`/api/pay/${other}?t=${url.searchParams.get('t')}`)).status).toBe(404); // a token only opens its own invoice

    const go = await request(app).get(`${url.pathname}${url.search}`);
    expect(go.status).toBe(303);
    expect(go.headers.location).toMatch(/^https:\/\/wipay\.example\/checkout\//);
    expect((await request(app).get(`/api/invoices/${id}`).set(staff)).body.data.wipayOrders).toHaveLength(1);
  });

  it('shows a page, not a dead portal redirect, when a checkout returns', async () => {
    const r = await request(app).get('/api/webhooks/wipay/return?order_id=nope&transaction_id=x&status=success');
    expect(r.status).toBe(400);
    expect(r.text).toContain('Something went wrong');
  });
});

describe('meetings booked by staff', () => {
  const slot = () => ({ clientId: 'local_0123456789abcdef01234567', email: 'spa@example.com', title: 'Kick-off call', startsAt: new Date(Date.now() + 3 * 864e5).toISOString(), durationMinutes: 45, timezone: 'America/Jamaica' });
  it('books a confirmed meeting for a client directly', async () => {
    const m = await request(app).post('/api/meetings/schedule').set(team).send(slot());
    expect(m.status).toBe(201);
    expect(m.body.data.status).toBe('confirmed');
    expect((await request(app).post('/api/meetings/schedule').set(alice).send(slot())).status).toBe(403);
    expect((await request(app).post('/api/meetings/schedule').set(team).send({ ...slot(), startsAt: '2020-01-01T10:00:00Z' })).status).toBe(422);
  });
});

describe('newsletter', () => {
  it('subscribes, unsubscribes with a signed link (page and one-click), and resubscribes', async () => {
    expect((await request(app).post('/api/newsletter').send({ email: 'Reader@Example.com' })).status).toBe(201);
    expect((await request(app).post('/api/newsletter').send({ email: 'reader@example.com' })).status).toBe(201); // idempotent
    const { Subscriber } = await import('../models/Subscriber.js');
    const sub = (await Subscriber.findOne({ email: 'reader@example.com' }))!;
    expect(await Subscriber.countDocuments({ email: 'reader@example.com' })).toBe(1);

    const { unsubscribeUrl } = await import('../services/newsletter.js');
    const url = new URL(unsubscribeUrl(sub.id));
    const page = await request(app).get(`${url.pathname}${url.search}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('<form method="post"'); // GET only asks; link scanners can't unsubscribe anyone
    expect((await Subscriber.findById(sub.id))!.status).toBe('subscribed');

    expect((await request(app).post(`${url.pathname}?s=${sub.id}&t=forged`)).status).toBe(404);
    const done = await request(app).post(`${url.pathname}${url.search}`).type('form').send({ 'List-Unsubscribe': 'One-Click' });
    expect(done.status).toBe(200);
    expect((await Subscriber.findById(sub.id))!.status).toBe('unsubscribed');

    await request(app).post('/api/newsletter').send({ email: 'reader@example.com' });
    expect((await Subscriber.findById(sub.id))!.status).toBe('subscribed');
  });

  it('gives staff the list, validates issues, and refuses to send while email is off', async () => {
    const n = await request(app).get('/api/staff/newsletter').set(team);
    expect(n.status).toBe(200);
    expect(n.body.data.subscribers).toBeGreaterThanOrEqual(1);
    expect(n.body.data.emailReady).toBe(false);
    expect((await request(app).get('/api/staff/newsletter').set(alice)).status).toBe(403);

    const issue = { subject: 'November notes', headline: 'What we shipped', body: 'A short update on what we built this month, and why.' };
    expect((await request(app).post('/api/staff/newsletter/send').set(team).send({ ...issue, ctaLabel: 'Read more' })).status).toBe(422); // label without link
    expect((await request(app).post('/api/staff/newsletter/send').set(team).send({ ...issue, ctaLabel: 'Read', ctaUrl: 'http://insecure.example' })).status).toBe(422);
    expect((await request(app).post('/api/staff/newsletter/send').set(team).send(issue)).status).toBe(503);
    expect((await request(app).post('/api/staff/newsletter/test').set(team).send(issue)).status).toBe(503);
  });

  it('renders the email with escaped content, an unsubscribe link and no business-name line', async () => {
    const { renderNewsletter } = await import('../services/newsletter.js');
    const { html, text } = renderNewsletter({ subject: 'S', headline: '<b>Hi</b>', body: 'One.\n\nTwo & three.' }, 'https://api.example.com/api/newsletter/unsubscribe?s=x&t=y');
    expect(html).toContain('&lt;b&gt;Hi&lt;/b&gt;');
    expect(html).toContain('Two &amp; three.');
    expect(html).toContain('href="https://api.example.com/api/newsletter/unsubscribe?s=x&amp;t=y"');
    expect(text).toContain('Unsubscribe: https://api.example.com/api/newsletter/unsubscribe?s=x&t=y');
  });
});
