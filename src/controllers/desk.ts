import type { RequestHandler } from 'express';
import { z } from 'zod';
import { HttpError, notFound } from '../lib/errors.js';
import { idParam, isStaff, ownerOf, scopeUserId } from '../lib/access.js';
import { Meeting, Notification, SupportRequest } from '../models/Desk.js';
import { formatRef, nextSeq } from '../models/Counter.js';
import { getUserEmail } from '../services/identity.js';
import { day, notify, sentOrThrow } from '../services/notify.js';
import { portalLink } from '../lib/links.js';
import { audit } from '../lib/audit.js';
import { notifyStaff, pushNotification, STAFF_INBOX } from '../services/push.js';
import { emailTeam, pushToTeam } from '../services/teamNotify.js';
import { teamEvent } from '../services/teamEvents.js';

const MEETING_KIND = { video: 'Video call', phone: 'Phone call', 'in-person': 'In person' } as const;

/** Handlers for routes/desk.ts (wiring, paths and middleware live there). */
/** Whose notifications a person sees: their own, plus the shared team inbox for staff. */
export const inbox = (req: import('express').Request) => ({ $in: isStaff(req) ? [req.principal!.clerkUserId, STAFF_INBOX] : [req.principal!.clerkUserId] });

export const postSupport: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ subject: z.string().trim().min(3).max(200), message: z.string().trim().min(10).max(5000) }).parse(req.body);
    const userId = ownerOf(req); // a team member's request belongs to the account; the email is still theirs
    const email = await getUserEmail(req.principal!.clerkUserId);
    if (!email) throw new HttpError(503, 'identity_unavailable', 'We could not confirm your email address. Please try again shortly.');
    const t = await SupportRequest.create({ ref: formatRef('SUP', await nextSeq('support')), clerkUserId: userId, email, subject: b.subject, message: b.message });
    await teamEvent(req, userId, { kind: 'support', summary: `Opened support request ${t.ref}: ${t.subject}`, url: '/portal/support' });
    await notify({ to: email, template: 'support-in', data: { ticket_ref: t.ref, issue_summary: t.subject }, dedupeKey: `support-in-${t.id}` });
    await notifyStaff({ title: `Support request ${t.ref}`, body: t.subject, url: '/(app)/support' });
    res.status(201).json({ data: t });
  } catch (e) { next(e); }
};

export const getSupport: RequestHandler = async (req, res, next) => {
  try {
    const filter: Record<string, unknown> = isStaff(req) && !req.query.clientId ? (typeof req.query.status === 'string' ? { status: req.query.status } : {}) : { clerkUserId: scopeUserId(req) };
    res.json({ data: await SupportRequest.find(filter).sort({ createdAt: -1 }).limit(100) });
  } catch (e) { next(e); }
};

export const postByIdResolve: RequestHandler = async (req, res, next) => {
  try {
    const t = await SupportRequest.findOneAndUpdate({ _id: idParam(req), status: 'open' }, { status: 'resolved', resolvedAt: new Date() }, { returnDocument: 'after' });
    if (!t) throw new HttpError(409, 'invalid_state', 'Only an open request can be resolved');
    await pushNotification(t.clerkUserId, { title: `${t.ref} resolved`, url: '/portal/support' });
    await audit(req, 'support.resolve', t.id, `${t.ref} resolved`);
    await notify({ to: t.email, template: 'support-done', data: { ticket_ref: t.ref, issue_summary: t.subject }, dedupeKey: `support-done-${t.id}` });
    res.json({ data: t });
  } catch (e) { next(e); }
};

export const getNotifications: RequestHandler = async (req, res, next) => {
  try {
    const userId = inbox(req);
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '30'), 10) || 30, 1), 100);
    const [items, unread] = await Promise.all([
      Notification.find({ clerkUserId: userId }).sort({ createdAt: -1 }).limit(limit),
      Notification.countDocuments({ clerkUserId: userId, readAt: { $exists: false } }),
    ]);
    res.json({ data: items, meta: { unread } });
  } catch (e) { next(e); }
};

export const postNotificationsReadAll: RequestHandler = async (req, res, next) => {
  try {
    await Notification.updateMany({ clerkUserId: inbox(req), readAt: { $exists: false } }, { readAt: new Date() });
    res.status(204).end();
  } catch (e) { next(e); }
};

export const postNotificationsByIdRead: RequestHandler = async (req, res, next) => {
  try {
    // Filtering on the owner means someone else's id is simply "not found".
    const n = await Notification.findOneAndUpdate({ _id: idParam(req), clerkUserId: inbox(req) }, { readAt: new Date() }, { returnDocument: 'after' });
    if (!n) throw notFound('Notification');
    res.json({ data: n });
  } catch (e) { next(e); }
};

export const postMeetings: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ title: z.string().trim().min(3).max(200), kind: z.enum(['video', 'phone', 'in-person']).default('video'), note: z.string().trim().max(1000).optional() }).parse(req.body);
    const email = await getUserEmail(req.principal!.clerkUserId);
    if (!email) throw new HttpError(503, 'identity_unavailable', 'We could not confirm your email address. Please try again shortly.');
    const m = await Meeting.create({ clerkUserId: ownerOf(req), email, ...b });
    await teamEvent(req, ownerOf(req), { kind: 'meeting', summary: `Asked for a meeting: ${m.title}`, url: '/portal/meetings' });
    await notifyStaff({ title: 'New meeting request', body: m.title, url: '/(app)/meetings' });
    res.status(201).json({ data: m });
  } catch (e) { next(e); }
};

export const getMeetings: RequestHandler = async (req, res, next) => {
  try {
    // Staff without ?clientId= get the queue across all clients (optionally one status); clients only ever get their own.
    const queue = isStaff(req) && !req.query.clientId;
    const filter: Record<string, unknown> = queue ? (typeof req.query.status === 'string' ? { status: req.query.status } : {}) : { clerkUserId: scopeUserId(req) };
    res.json({ data: await Meeting.find(filter).sort({ createdAt: -1 }).limit(100) });
  } catch (e) { next(e); }
};

export const postMeetingsSchedule: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({
      clientId: z.string().min(1).max(100), email: z.string().email(), title: z.string().trim().min(3).max(200),
      kind: z.enum(['video', 'phone', 'in-person']).default('video'), note: z.string().trim().max(1000).optional(),
      startsAt: z.coerce.date().refine((d) => d.getTime() > Date.now(), 'Must be in the future'), durationMinutes: z.number().int().min(15).max(480), timezone: z.string().min(2).max(60),
    }).parse(req.body);
    const m = await Meeting.create({ clerkUserId: b.clientId, email: b.email, title: b.title, kind: b.kind, note: b.note, status: 'confirmed', startsAt: b.startsAt, durationMinutes: b.durationMinutes, timezone: b.timezone });
    await audit(req, 'meeting.schedule', m.id, `Meeting "${m.title}" booked`);
    const data = { meeting_title: m.title, meeting_date: new Intl.DateTimeFormat('en', { dateStyle: 'full', timeZone: b.timezone }).format(b.startsAt), meeting_time: new Intl.DateTimeFormat('en', { timeStyle: 'short', timeZone: b.timezone }).format(b.startsAt), timezone: b.timezone, duration: `${b.durationMinutes} minutes` };
    const key = `meeting-confirm-${m.id}-${b.startsAt.getTime()}`;
    await notify({ to: m.email, recipientId: m.clerkUserId, template: 'meeting-confirm', data, dedupeKey: key });
    await emailTeam({ ownerId: m.clerkUserId, template: 'meeting-confirm', data, dedupeKey: key, alreadySent: [m.email] });
    await pushToTeam(m.clerkUserId, { title: `Meeting booked: ${m.title}`, url: '/portal/meetings' }, 'meetings');
    res.status(201).json({ data: m });
  } catch (e) { next(e); }
};

export const postMeetingsByIdConfirm: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ startsAt: z.coerce.date().refine((d) => d.getTime() > Date.now(), 'Must be in the future'), durationMinutes: z.number().int().min(15).max(480), timezone: z.string().min(2).max(60) }).parse(req.body);
    const was = await Meeting.findOneAndUpdate({ _id: idParam(req), status: { $ne: 'cancelled' } }, { status: 'confirmed', ...b }, { returnDocument: 'before' });
    const m = was && await Meeting.findById(was._id);
    if (!was || !m) throw notFound('Meeting');
    // Already confirmed, and now at another time: the client hears that it moved, and from when.
    const before = was.status === 'confirmed' && was.startsAt && was.startsAt.getTime() !== b.startsAt.getTime() ? was.startsAt : null;
    const note = { title: `${before ? 'Meeting moved' : 'Meeting confirmed'}: ${m.title}`, url: '/portal/meetings' };
    await pushNotification(m.clerkUserId, note, 'meetings');
    await pushToTeam(m.clerkUserId, note, 'meetings');
    await audit(req, 'meeting.confirm', m.id, `Meeting "${m.title}" ${before ? 'moved' : 'confirmed'}`);
    const time = new Intl.DateTimeFormat('en', { timeStyle: 'short', timeZone: b.timezone }).format(b.startsAt);
    const data = { meeting_title: m.title, meeting_date: new Intl.DateTimeFormat('en', { dateStyle: 'full', timeZone: b.timezone }).format(b.startsAt), meeting_time: time, timezone: b.timezone, duration: `${b.durationMinutes} minutes` };
    if (before) {
      const moved = { ...data, dashboard_url: portalLink('/meetings'), meeting_format: MEETING_KIND[m.kind], previous_meeting: `${new Intl.DateTimeFormat('en', { dateStyle: 'full', timeZone: b.timezone }).format(before)}, ${new Intl.DateTimeFormat('en', { timeStyle: 'short', timeZone: b.timezone }).format(before)}` };
      const movedKey = `meeting-moved-${m.id}-${m.updatedAt.getTime()}`; // it can move back and forth: each move is news
      await notify({ to: m.email, recipientId: m.clerkUserId, template: 'meeting-moved', data: moved, dedupeKey: movedKey });
      await emailTeam({ ownerId: m.clerkUserId, template: 'meeting-moved', data: moved, dedupeKey: movedKey, alreadySent: [m.email], includeOwner: true });
      return void res.json({ data: m });
    }
    const key = `meeting-confirm-${m.id}-${b.startsAt.getTime()}`;
    await notify({ to: m.email, recipientId: m.clerkUserId, template: 'meeting-confirm', data, dedupeKey: key });
    // The rest of the account (the owner too, when a member booked it) gets the same confirmation.
    await emailTeam({ ownerId: m.clerkUserId, template: 'meeting-confirm', data, dedupeKey: key, alreadySent: [m.email], includeOwner: true });
    res.json({ data: m });
  } catch (e) { next(e); }
};

/** What was agreed, written by staff after the meeting. Once per meeting. */
export const postMeetingsByIdFollowUp: RequestHandler = async (req, res, next) => {
  try {
    const { points } = z.object({ points: z.array(z.string().trim().min(1).max(300)).min(1).max(12) }).strict().parse(req.body);
    const m = await Meeting.findById(idParam(req));
    if (!m) throw notFound('Meeting');
    if (m.status !== 'confirmed' || !m.startsAt || m.startsAt > new Date()) throw new HttpError(409, 'invalid_state', 'Notes can be sent once the meeting has happened');
    const data = { meeting_title: m.title, ...Object.fromEntries(points.map((p, i) => [`point_${i + 1}`, p])) };
    const key = `meeting-follow-${m.id}`;
    const r = sentOrThrow(await notify({ to: m.email, recipientId: m.clerkUserId, template: 'meeting-follow', data, dedupeKey: key }));
    await emailTeam({ ownerId: m.clerkUserId, template: 'meeting-follow', data, dedupeKey: key, alreadySent: [m.email], includeOwner: true });
    await audit(req, 'meeting.follow_up', m.id, `Notes from "${m.title}" sent`);
    res.status(201).json({ data: r });
  } catch (e) { next(e); }
};

export const postMeetingsByIdCancel: RequestHandler = async (req, res, next) => {
  try {
    const filter: Record<string, unknown> = { _id: idParam(req), status: { $ne: 'cancelled' } };
    if (!isStaff(req)) filter.clerkUserId = ownerOf(req); // a client can only cancel their own account's
    const m = await Meeting.findOneAndUpdate(filter, { status: 'cancelled' }, { returnDocument: 'after' });
    if (!m) throw notFound('Meeting');
    if (isStaff(req)) await audit(req, 'meeting.cancel', m.id, `Meeting "${m.title}" cancelled`);
    else await teamEvent(req, m.clerkUserId, { kind: 'meeting_cancel', summary: `Cancelled the meeting: ${m.title}`, url: '/portal/meetings' });
    if (m.startsAt) {
      const data = { meeting_title: m.title, meeting_date: day(m.startsAt) };
      await notify({ to: m.email, recipientId: m.clerkUserId, template: 'meeting-cancel', data, dedupeKey: `meeting-cancel-${m.id}` });
      await emailTeam({ ownerId: m.clerkUserId, template: 'meeting-cancel', data, dedupeKey: `meeting-cancel-${m.id}`, alreadySent: [m.email], includeOwner: true });
    }
    res.json({ data: m });
  } catch (e) { next(e); }
};
