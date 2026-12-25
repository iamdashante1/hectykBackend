import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { errorKind, HOURLY_LIMIT, reportProblem, safePath } from './problems.js';
import { forgetFlags, setFlag } from './flags.js';
import { runOnce } from '../jobs/runner.js';
import { errorHandler, HttpError } from '../lib/errors.js';
import { alertOnError } from '../middleware/alertOnError.js';
import { Notification } from '../models/Desk.js';
import { Problem } from '../models/Problem.js';

let mongod: MongoMemoryServer;
beforeAll(async () => { mongod = await MongoMemoryServer.create(); await mongoose.connect(mongod.getUri()); await Problem.init(); }, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });
beforeEach(async () => { await mongoose.connection.db!.dropDatabase(); forgetFlags(); });

const alerts = async () => (await Notification.find({ clerkUserId: 'staff' }).sort({ createdAt: 1 }).lean()).map((n) => `${n.title}: ${n.body}`);
const at = (hours: number) => new Date(Date.UTC(2027, 0, 5, 10) + hours * 3_600_000);
const settled = (n: number) => expect.poll(async () => (await alerts()).length).toBe(n);

describe('problem alerts', () => {
  it('alerts once, then after 6 hours with how often it happened', async () => {
    for (const h of [0, 0.1, 1, 5.9]) await reportProblem('Website', 'On /pricing', at(h));
    expect(await alerts()).toEqual(['A page crashed on the website: On /pricing']);
    await reportProblem('Website', 'On /pricing', at(6.1));
    expect((await alerts())[1]).toContain('3 more times');
  });

  it('sends one alert for the same problem reported many times at once', async () => {
    await Promise.all(Array.from({ length: 5 }, () => reportProblem('API', 'TypeError on GET /api/me', at(0))));
    expect(await alerts()).toHaveLength(1);
  });

  it('limits different problems per hour, says so once, and stores no more of them', async () => {
    for (let i = 0; i < 40; i++) await reportProblem('Website', `On /page-${i}`, at(0.5));
    const all = await alerts();
    expect(all).toHaveLength(HOURLY_LIMIT + 1);
    expect(all.at(-1)).toContain('More problems than usual');
    expect(await Problem.countDocuments()).toBe(HOURLY_LIMIT + 1); // the problems, and the hour itself
    await reportProblem('Website', 'On /later', at(1.5));
    expect(await alerts()).toHaveLength(HOURLY_LIMIT + 2);
  });

  it('can be switched off', async () => {
    await setFlag('problem-alerts', false, undefined, 'boss');
    await reportProblem('API', 'x', at(0));
    expect(await alerts()).toEqual([]);
  });

  it('keeps names, ids, links and codes out', () => {
    expect(safePath('/api/staff/clients/user_2abC/notes?email=a@b.co')).toBe('/api/staff/clients/:id/notes');
    expect(safePath('/portal/projects/65f0c0ffee65f0c0ffee65f0')).toBe('/portal/projects/:id');
    expect(safePath(`/api/review/${'aB3_'.repeat(10)}xyz/approve`)).toBe('/api/review/:id/approve');
    expect(safePath('/Call%20me/<b>now')).toBe('/:id/:id');
    expect(errorKind('TypeError')).toBe('TypeError');
    expect(errorKind('alex@example.com')).toBe('Error');
  });

  it('hears about real API failures, not refusals or bad requests', async () => {
    const app = express();
    app.get('/fail/:id', () => { throw new TypeError('secret alex@example.com'); });
    app.get('/refused', () => { throw new HttpError(503, 'off', 'Off'); });
    app.post('/json', express.json(), (_q, r) => void r.end());
    app.use(alertOnError, errorHandler);
    await request(app).get('/refused').expect(503);
    await request(app).post('/json').type('json').send('{bad');
    await request(app).get('/fail/123').expect(500);
    await settled(1);
    expect(await alerts()).toEqual(['The API had an error: TypeError on GET /fail/:id']);
  });

  it('hears about an automatic job that failed', async () => {
    await runOnce({ name: 'invoice-reminders', everyMs: 1000, run: async () => { throw new Error('secret'); } }, 'me');
    expect(await alerts()).toEqual(['An automatic job failed: invoice-reminders']);
  });
});
