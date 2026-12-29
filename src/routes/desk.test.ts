import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../middleware/auth.js', async () => {
  const { unauthorized, forbidden } = await import('../lib/errors.js');
  type Req = { header: (n: string) => string | undefined; principal?: { clerkUserId: string; role: string; ownerId?: string } };
  type Next = (e?: unknown) => void;
  const pass = (_q: unknown, _s: unknown, next: Next) => next();
  return {
    clerkConfigured: true, authenticate: pass, optionalAuth: pass, ownerOrStaff: pass,
    requireAuth: (req: Req, _s: unknown, next: Next) => {
      const id = req.header('x-test-user');
      if (!id) return next(unauthorized());
      req.principal = { clerkUserId: id, role: req.header('x-test-role') ?? 'client', ownerId: req.header('x-test-owner') };
      next();
    },
    requireRole: (...roles: string[]) => (req: Req, _s: unknown, next: Next) => (roles.includes(req.principal?.role ?? '') ? next() : next(forbidden())),
  };
});
vi.mock('../services/identity.js', () => ({
  setOnboarded: async () => {}, isOnboarded: async () => false, searchUsers: async () => [], inviteUser: async () => 'sent',
  getUserEmail: async (id: string) => `${id}@example.com`,
  describeUsers: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { id, name: `Name of ${id}`, email: `${id}@example.com` }])),
}));
// Real renderer, fake Resend: `sent` holds what would have gone out.
interface Sent { to: string; template: string; subject: string; html: string; text: string }
const sent: Sent[] = [];
let resendDown = false;
vi.mock('../services/email.js', async () => {
  const { renderEmail } = await import('../email/templates.js');
  const defaults = { dashboard_url: 'https://app.test/portal', settings_url: 'https://app.test/s', support_url: 'https://app.test/h', team_email: 'team@app.test' };
  return {
    teamAddress: () => 'team@app.test',
    sendTemplate: async (o: { to: string; template: string; data: Record<string, string> }) => {
      if (resendDown) return { status: 'failed', error: 'down' };
      try { sent.push({ to: o.to, template: o.template, ...renderEmail(o.template, o.data, { defaults, allowHttp: true }) }); return { status: 'accepted', providerId: 'x' }; }
      catch (e) { return { status: 'failed', error: (e as Error).message }; }
    },
  };
});

let mongod: MongoMemoryServer, app: import('express').Express;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  Object.assign(process.env, { MONGODB_URI: mongod.getUri(), PORTAL_ENABLED: 'true', API_PUBLIC_URL: 'https://api.example.com', PAY_LINK_SECRET: 'test-pay-link-secret-0123456789' });
  await mongoose.connect(mongod.getUri());
  app = (await import('../app.js')).createApp();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(() => { sent.length = 0; resendDown = false; });

const staff = { 'x-test-user': 'staff_1', 'x-test-role': 'admin' };
const alice = { 'x-test-user': 'alice' }, bob = { 'x-test-user': 'bob' }, amy = { 'x-test-user': 'amy', 'x-test-owner': 'alice' };
const MEET = 'https://meet.google.com/abc-defg-hij';
const path = (url: string) => url.replace('https://api.example.com', '');

describe('meeting links and calendar', () => {
  // 8:30 pm in Jamaica (UTC-5, no clock changes) is already the next day in UTC.
  const year = new Date().getUTCFullYear() + 1, startsAt = `${year}-03-10T01:30:00.000Z`;
  const book = (over: object = {}) => request(app).post('/api/meetings/schedule').set(staff).send({ clientId: 'alice', email: 'alice@example.com', title: 'Design; review, v2', startsAt, durationMinutes: 45, timezone: 'America/Jamaica', ...over });
  const confirm = (id: string, over: object = {}) => request(app).post(`/api/meetings/${id}/confirm`).set(staff).send({ startsAt, durationMinutes: 45, timezone: 'America/Jamaica', ...over });
  const mine = async (id: string) => (await request(app).get('/api/meetings').set(alice)).body.data.find((m: { _id: string }) => m._id === id);

  it('emails the link and a calendar file with the right time in Jamaica', async () => {
    const m = (await book({ link: MEET }).expect(201)).body.data;
    expect(sent.map((s) => s.template)).toEqual(['meeting-confirm']);
    expect(sent[0]!.html).toContain(`href="${MEET}"`);
    expect(sent[0]!.text).toContain('March 9'); // the day in Jamaica
    expect(sent[0]!.text).toContain('Google Meet');
    expect(sent[0]!.html).toContain('March 9'); // shown in the email itself, not only its text version
    const url = (await mine(m._id)).calendarUrl as string;
    expect(sent[0]!.html).toContain(url.replace(/&/g, '&amp;'));
    const r = await request(app).get(path(url)).expect(200); // no account needed
    expect(r.headers['content-type']).toContain('text/calendar');
    const ics = r.text.replace(/\r\n /g, '');
    expect(ics).toContain(`DTSTART:${year}0310T013000Z`);
    expect(ics).toContain(`DTEND:${year}0310T021500Z`);
    expect(ics).toContain('SUMMARY:Design\\; review\\, v2 (Hectyk)');
    expect(ics).toContain(`URL:${MEET}`);
    expect(r.text.split('\r\n').every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
    // Moved: the same link gives the new time under the same entry.
    await confirm(m._id, { startsAt: `${year}-03-11T15:00:00.000Z` }).expect(200);
    expect(sent.at(-1)).toMatchObject({ template: 'meeting-moved' });
    expect(sent.at(-1)!.html).toContain(`href="${MEET}"`); // kept when the time changes
    expect((await request(app).get(path(url))).text).toContain(`DTSTART:${year}0311T150000Z`);
    // Cancelled: nothing to add any more.
    await request(app).post(`/api/meetings/${m._id}/cancel`).set(alice).expect(200);
    await request(app).get(path(url)).expect(404);
    expect((await mine(m._id)).calendarUrl).toBeUndefined();
  });
  it('sends the confirmation again when a link is added, not when nothing changed', async () => {
    const m = (await book()).body.data;
    expect(sent[0]!.html).not.toContain('Join meeting');
    await confirm(m._id); await confirm(m._id, { link: MEET }); await confirm(m._id, { link: MEET }); await confirm(m._id);
    expect(sent.map((s) => s.template)).toEqual(['meeting-confirm', 'meeting-confirm']);
    expect((await mine(m._id)).link).toBe(MEET);
    await confirm(m._id, { link: '' });
    expect((await mine(m._id)).link).toBeFalsy();
  });
  it('accepts https links only, from staff only', async () => {
    for (const link of ['http://zoom.us/j/1', 'javascript:alert(1)', 'zoom.us/j/1', 'data:text/html,x']) expect([link, (await book({ link })).status]).toEqual([link, 422]);
    const asked = (await request(app).post('/api/meetings').set(alice).send({ title: 'A call', link: MEET })).body.data;
    expect(asked.link).toBeUndefined();
  });
  it('refuses a calendar link that is unsigned, changed, expired or for another meeting', async () => {
    const a = (await book()).body.data, b = (await book()).body.data;
    const url = path((await mine(a._id)).calendarUrl);
    const { signPath } = await import('../lib/tokens.js');
    const { calendarPurpose } = await import('../services/meetings.js');
    for (const bad of [`/api/meeting-calendar/${a._id}`, `${url}x`, url.replace(a._id, b._id), `/api/meeting-calendar/${a._id}?${new URLSearchParams(signPath(calendarPurpose(a._id), -10))}`, '/api/meeting-calendar/nope'])
      expect([bad, (await request(app).get(bad)).status]).toEqual([bad, 404]);
  });
});

describe('support conversations', () => {
  const open = async (who: Record<string, string> = alice) => (await request(app).post('/api/support').set(who).send({ subject: 'Form is broken', message: 'The form does not send.' }).expect(201)).body.data;
  const reply = (id: string, who: Record<string, string>, message = 'Fixed now.\n\nPlease <b>try</b> again.') => request(app).post(`/api/support/${id}/replies`).set(who).send({ message });
  const get = async (id: string, who: Record<string, string> = alice) => (await request(app).get('/api/support').set(who)).body.data.find((t: { _id: string }) => t._id === id);

  it('goes back and forth, and tells the other side each time', async () => {
    const { Notification } = await import('../models/Desk.js');
    const { STAFF_INBOX } = await import('../services/push.js');
    const t = await open(); sent.length = 0;
    const r = await reply(t._id, staff).expect(201);
    expect(r.body.data.emailed).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'alice@example.com', template: 'support-reply' });
    expect(sent[0]!.text).toContain('Fixed now.');
    expect(sent[0]!.html).toContain('&lt;b&gt;try');
    expect(sent[0]!.html).toContain(`/portal/support?request=${t._id}`);
    expect(await Notification.countDocuments({ clerkUserId: 'alice', url: `/portal/support?request=${t._id}` })).toBe(1);
    await reply(t._id, alice, 'It works, thanks').expect(201);
    expect(await Notification.countDocuments({ clerkUserId: STAFF_INBOX, url: `/(app)/support/${t._id}`, title: `Reply on ${t.ref}` })).toBe(1);
    const seen = await get(t._id);
    expect(seen.replies.map((x: { from: string; name?: string }) => [x.from, x.name])).toEqual([['team', undefined], ['client', 'Name of alice']]);
    expect(JSON.stringify(seen)).not.toContain('staff_1'); // clients never see which team member's account it was
  });
  it('keeps other clients out, and lets the same account’s team in', async () => {
    const t = await open();
    await reply(t._id, bob).expect(404);
    await request(app).post(`/api/support/${t._id}/replies`).send({ message: 'x' }).expect(401);
    expect(await get(t._id, bob)).toBeUndefined();
    await reply(t._id, amy).expect(201);
    expect((await get(t._id)).replies).toHaveLength(1);
  });
  it('opens a resolved request again when the client replies, and can be resolved again with an email', async () => {
    const t = await open();
    const resolve = () => request(app).post(`/api/support/${t._id}/resolve`).set(staff).expect(200);
    await resolve();
    await reply(t._id, staff).expect(201);
    expect((await get(t._id)).status).toBe('resolved'); // the team can add a word without opening it
    await reply(t._id, alice, 'Still broken').expect(201);
    expect(await get(t._id)).toMatchObject({ status: 'open' });
    expect((await get(t._id)).resolvedAt).toBeUndefined();
    await resolve();
    expect(sent.filter((s) => s.template === 'support-done')).toHaveLength(2);
  });
  it('refuses empty, oversized and forged replies, says when the email failed, and stops at the limit', async () => {
    const { MAX_REPLIES, SupportRequest } = await import('../models/Desk.js');
    const t = await open();
    await reply(t._id, alice, '   ').expect(422);
    await reply(t._id, alice, 'x'.repeat(5001)).expect(422);
    await request(app).post(`/api/support/${t._id}/replies`).set(alice).send({ message: 'hi', from: 'team' }).expect(422);
    resendDown = true;
    const r = await reply(t._id, staff).expect(201);
    expect(r.body.data.emailed).toBe(false);
    await SupportRequest.updateOne({ _id: t._id }, { replies: Array.from({ length: MAX_REPLIES }, () => ({ from: 'client', message: 'x' })) });
    await reply(t._id, alice).expect(409);
  });
  it('tells a team member who opened the request, as well as the owner', async () => {
    const { Notification } = await import('../models/Desk.js');
    await (await import('../models/Team.js')).Membership.create({ memberId: 'amy', ownerId: 'alice', email: 'amy@example.com' });
    const t = await open(amy);
    await reply(t._id, staff).expect(201);
    expect(await Notification.countDocuments({ clerkUserId: { $in: ['alice', 'amy'] }, url: `/portal/support?request=${t._id}` })).toBe(2);
    expect(sent.at(-1)!.to).toBe('amy@example.com');
  });
});

describe('cancelling a meeting tells the other side', () => {
  const inbox = async (id: string) => (await (await import('../models/Desk.js')).Notification.find({ clerkUserId: id }).lean()).map((n) => n.title);
  it('the team hears when a client cancels', async () => {
    const m = (await request(app).post('/api/meetings').set(bob).send({ title: 'Catch up' })).body.data;
    await request(app).post(`/api/meetings/${m._id}/cancel`).set(bob).expect(200);
    expect(await inbox('staff')).toContain('Meeting cancelled by the client');
    expect(await inbox('bob')).not.toContain('Meeting request closed: Catch up');
  });
  it('the client hears when staff close a request that had no time', async () => {
    const m = (await request(app).post('/api/meetings').set(bob).send({ title: 'Quick chat' })).body.data;
    await request(app).post(`/api/meetings/${m._id}/cancel`).set(staff).expect(200);
    expect(await inbox('bob')).toContain('Meeting request closed: Quick chat');
  });
  it('a booked meeting reaches the owner’s bell, and an unknown time zone is refused', async () => {
    const book = (timezone: string) => request(app).post('/api/meetings/schedule').set(staff).send({ clientId: 'bob', email: 'bob@example.com', title: 'Kickoff call', startsAt: new Date(Date.now() + 864e5), durationMinutes: 30, timezone });
    expect((await book('Mars/Olympus')).status).toBe(422);
    expect((await book('America/Jamaica')).status).toBe(201);
    expect(await inbox('bob')).toContain('Meeting booked: Kickoff call');
  });
});
