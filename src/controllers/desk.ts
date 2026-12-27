import type { RequestHandler } from 'express';
import { z } from 'zod';
import { HttpError, notFound } from '../lib/errors.js';
import { idParam, isStaff, ownerOf, scopeUserId } from '../lib/access.js';
import { MAX_REPLIES, Meeting, Notification, SupportRequest } from '../models/Desk.js';
import { formatRef, nextSeq } from '../models/Counter.js';
import { sendPage } from '../lib/page.js';
import { pathSignatureValid } from '../lib/tokens.js';
import { describeUsers, getUserEmail } from '../services/identity.js';
import { calendarFile, calendarPurpose, calendarUrl, clockTime, confirmKey, longDate, meetingData, type MeetingDoc } from '../services/meetings.js';
import { timezone } from '../schemas/common.js';
import { personOf } from '../services/orgs.js';
import { notify, sentOrThrow } from '../services/notify.js';
import { portalLink } from '../lib/links.js';
import { recordEngagement } from '../services/offers.js';
import { audit } from '../lib/audit.js';
import { notifyStaff, pushNotification, STAFF_INBOX } from '../services/push.js';
import { askedBy, emailTeam, pushToTeam } from '../services/teamNotify.js';
import { teamEvent } from '../services/teamEvents.js';

/** A video call link. An empty one removes it. */
const videoLink = z.union([z.literal(''), z.string().trim().max(500).url().refine((u) => /^https:\/\//i.test(u), 'Use a link that starts with https://')]);
/** What the portal and the app get: the meeting, plus its "Add to calendar" link while there is something to add. */
const shown = (m: MeetingDoc) => ({ ...m.toJSON(), calendarUrl: calendarUrl(m) });

/** Handlers for routes/desk.ts (wiring, paths and middleware live there). */
/** Whose notifications a person sees: their own, plus the shared team inbox for staff. */
export const inbox = (req: import('express').Request) => ({ $in: isStaff(req) ? [req.principal!.clerkUserId, STAFF_INBOX] : [req.principal!.clerkUserId] });

export const postSupport: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ subject: z.string().trim().min(3).max(200), message: z.string().trim().min(10).max(5000) }).parse(req.body);
    const userId = ownerOf(req); // a team member's request belongs to the account; the email is still theirs
    const email = await getUserEmail(req.principal!.clerkUserId);
    if (!email) throw new HttpError(503, 'identity_unavailable', 'We could not confirm your email address. Please try again shortly.');
    const t = await SupportRequest.create({ ref: formatRef('SUP', await nextSeq('support')), clerkUserId: userId, openedBy: req.principal!.clerkUserId, email, subject: b.subject, message: b.message });
    await teamEvent(req, userId, { kind: 'support', summary: `Opened support request ${t.ref}: ${t.subject}`, url: '/portal/support' });
    await notify({ to: email, template: 'support-in', data: { ticket_ref: t.ref, issue_summary: t.subject }, dedupeKey: `support-in-${t.id}` });
    await notifyStaff({ title: `Support request ${t.ref}`, body: t.subject, url: `/(app)/support/${t.id}` });
    res.status(201).json({ data: t });
  } catch (e) { next(e); }
};

export const getSupport: RequestHandler = async (req, res, next) => {
  try {
    const filter: Record<string, unknown> = isStaff(req) && !req.query.clientId ? (typeof req.query.status === 'string' ? { status: req.query.status } : {}) : { clerkUserId: scopeUserId(req) };
    res.json({ data: await SupportRequest.find(filter).sort({ createdAt: -1 }).limit(100) });
  } catch (e) { next(e); }
};

export const getSupportById: RequestHandler = async (req, res, next) => {
  try {
    const t = await SupportRequest.findOne({ _id: idParam(req), ...(isStaff(req) ? {} : { clerkUserId: ownerOf(req) }) });
    if (!t) throw notFound('Support request');
    res.json({ data: t });
  } catch (e) { next(e); }
};

/**
 * The next message in a request. The team's goes to the client by email and as a portal notice; the client's goes to the
 * team, and opens the request again if it was resolved. A client can only write in their own account's requests.
 */
export const postSupportByIdReplies: RequestHandler = async (req, res, next) => {
  try {
    const { message } = z.object({ message: z.string().trim().min(1).max(5000) }).strict().parse(req.body);
    const staff = isStaff(req);
    const id = idParam(req);
    const mine = staff ? { _id: id } : { _id: id, clerkUserId: ownerOf(req) };
    const me = req.principal!.clerkUserId;
    if (!(await SupportRequest.exists(mine))) throw notFound('Support request');
    const name = staff ? undefined : (await describeUsers([me]).catch(() => ({}) as Awaited<ReturnType<typeof describeUsers>>))[me]?.name || undefined;
    const t = await SupportRequest.findOneAndUpdate(
      { ...mine, [`replies.${MAX_REPLIES - 1}`]: { $exists: false } },
      { $push: { replies: { from: staff ? 'team' : 'client', name, message } }, ...(staff ? {} : { $set: { status: 'open' }, $unset: { resolvedAt: 1 } }) },
      { returnDocument: 'after' },
    );
    if (!t) throw new HttpError(409, 'conversation_full', 'This conversation is full. Please start a new request.');
    let emailed = false;
    if (staff) {
      const reply = t.replies[t.replies.length - 1]!;
      const asked = await askedBy(t.clerkUserId, t);
      for (const to of new Set([await personOf(t.clerkUserId), asked.person])) await pushNotification(to, { title: `New reply: ${t.subject}`.slice(0, 200), url: `/portal/support?request=${t.id}` }, undefined, t.clerkUserId);
      await audit(req, 'support.reply', t.id, `Replied to ${t.ref}`);
      const lines = message.split(/\n+/).map((l) => l.trim()).filter(Boolean);
      const r = asked.email && await notify({
        to: asked.email, template: 'support-reply', dedupeKey: `support-reply-${reply._id}`,
        data: { ticket_ref: t.ref, issue_summary: t.subject, reply_url: portalLink(`/support?request=${t.id}`, t.clerkUserId), ...Object.fromEntries(lines.map((l, i) => [`line_${i + 1}`, l])) },
      });
      emailed = !!r && r.status === 'accepted';
    } else {
      await teamEvent(req, t.clerkUserId, { kind: 'support', summary: `Replied to support request ${t.ref}: ${t.subject}`, url: '/portal/support' });
      await notifyStaff({ title: `Reply on ${t.ref}`, body: t.subject, url: `/(app)/support/${t.id}` });
    }
    res.status(201).json({ data: staff ? { ...t.toJSON(), emailed } : t });
  } catch (e) { next(e); }
};

export const postByIdResolve: RequestHandler = async (req, res, next) => {
  try {
    const t = await SupportRequest.findOneAndUpdate({ _id: idParam(req), status: 'open' }, { status: 'resolved', resolvedAt: new Date() }, { returnDocument: 'after' });
    if (!t) throw new HttpError(409, 'invalid_state', 'Only an open request can be resolved');
    const asked = await askedBy(t.clerkUserId, t);
    for (const to of new Set([await personOf(t.clerkUserId), asked.person])) await pushNotification(to, { title: `${t.ref} resolved`, url: `/portal/support?request=${t.id}` }, undefined, t.clerkUserId);
    await audit(req, 'support.resolve', t.id, `${t.ref} resolved`);
    if (asked.email) await notify({ to: asked.email, template: 'support-done', data: { ticket_ref: t.ref, issue_summary: t.subject }, dedupeKey: `support-done-${t.id}-${t.resolvedAt!.getTime()}` }); // it can be opened again and resolved again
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
    const m = await Meeting.create({ clerkUserId: ownerOf(req), openedBy: req.principal!.clerkUserId, email, ...b });
    if (!isStaff(req)) await recordEngagement({ account: ownerOf(req) }, 'meeting');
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
    res.json({ data: (await Meeting.find(filter).sort({ createdAt: -1 }).limit(100)).map(shown) });
  } catch (e) { next(e); }
};

export const getMeetingsById: RequestHandler = async (req, res, next) => {
  try {
    const m = await Meeting.findOne({ _id: idParam(req), ...(isStaff(req) ? {} : { clerkUserId: ownerOf(req) }) });
    if (!m) throw notFound('Meeting');
    res.json({ data: shown(m) });
  } catch (e) { next(e); }
};

export const postMeetingsSchedule: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({
      clientId: z.string().min(1).max(100), email: z.string().email(), title: z.string().trim().min(3).max(200),
      kind: z.enum(['video', 'phone', 'in-person']).default('video'), note: z.string().trim().max(1000).optional(),
      startsAt: z.coerce.date().refine((d) => d.getTime() > Date.now(), 'Must be in the future'), durationMinutes: z.number().int().min(15).max(480), timezone, link: videoLink.optional(),
    }).parse(req.body);
    const m = await Meeting.create({ clerkUserId: b.clientId, email: b.email, title: b.title, kind: b.kind, note: b.note, status: 'confirmed', startsAt: b.startsAt, durationMinutes: b.durationMinutes, timezone: b.timezone, link: b.link || undefined });
    await audit(req, 'meeting.schedule', m.id, `Meeting "${m.title}" booked`);
    const data = meetingData(m);
    const key = confirmKey(m);
    await notify({ to: m.email, recipientId: m.clerkUserId, template: 'meeting-confirm', data, dedupeKey: key });
    await emailTeam({ ownerId: m.clerkUserId, template: 'meeting-confirm', data, dedupeKey: key, alreadySent: [m.email] });
    const note = { title: `Meeting booked: ${m.title}`, url: '/portal/meetings' };
    await pushNotification(m.clerkUserId, note, 'meetings');
    await pushToTeam(m.clerkUserId, note, 'meetings');
    res.status(201).json({ data: shown(m) });
  } catch (e) { next(e); }
};

export const postMeetingsByIdConfirm: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ startsAt: z.coerce.date().refine((d) => d.getTime() > Date.now(), 'Must be in the future'), durationMinutes: z.number().int().min(15).max(480), timezone, link: videoLink.optional() }).parse(req.body);
    const was = await Meeting.findOneAndUpdate({ _id: idParam(req), status: { $ne: 'cancelled' } }, { status: 'confirmed', ...b }, { returnDocument: 'before' });
    const m = was && await Meeting.findById(was._id);
    if (!was || !m) throw notFound('Meeting');
    // Already confirmed, and now at another time: the client hears that it moved, and from when.
    const before = was.status === 'confirmed' && was.startsAt && was.startsAt.getTime() !== b.startsAt.getTime() ? was.startsAt : null;
    // Same time, but a new length, time zone or link: the confirmation goes out again, also when it goes back to how it was.
    const changed = was.status === 'confirmed' && (was.durationMinutes !== m.durationMinutes || was.timezone !== m.timezone || (!!m.link && was.link !== m.link));
    const note = { title: `${before ? 'Meeting moved' : 'Meeting confirmed'}: ${m.title}`, url: '/portal/meetings' };
    await pushNotification(m.clerkUserId, note, 'meetings');
    await pushToTeam(m.clerkUserId, note, 'meetings');
    await audit(req, 'meeting.confirm', m.id, `Meeting "${m.title}" ${before ? 'moved' : 'confirmed'}`);
    const data = meetingData(m), { email } = await askedBy(m.clerkUserId, m);
    if (before) {
      const moved = { ...data, previous_meeting: `${longDate(before, b.timezone)}, ${clockTime(before, b.timezone)}` };
      const movedKey = `meeting-moved-${m.id}-${m.updatedAt.getTime()}`; // it can move back and forth: each move is news
      if (email) await notify({ to: email, recipientId: m.clerkUserId, template: 'meeting-moved', data: moved, dedupeKey: movedKey });
      await emailTeam({ ownerId: m.clerkUserId, template: 'meeting-moved', data: moved, dedupeKey: movedKey, alreadySent: [email], includeOwner: true });
      return void res.json({ data: shown(m) });
    }
    const key = changed ? `meeting-confirm-${m.id}-u${m.updatedAt.getTime()}` : confirmKey(m);
    if (was.status === 'confirmed' && !changed) return void res.json({ data: shown(m) }); // nothing new to say
    if (email) await notify({ to: email, recipientId: m.clerkUserId, template: 'meeting-confirm', data, dedupeKey: key });
    // The rest of the account (the owner too, when a member booked it) gets the same confirmation.
    await emailTeam({ ownerId: m.clerkUserId, template: 'meeting-confirm', data, dedupeKey: key, alreadySent: [email], includeOwner: true });
    res.json({ data: shown(m) });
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
    const { email } = await askedBy(m.clerkUserId, m);
    if (!email) throw new HttpError(503, 'identity_unavailable', 'We could not look up who to send this to. Please try again shortly.');
    const r = sentOrThrow(await notify({ to: email, recipientId: m.clerkUserId, template: 'meeting-follow', data, dedupeKey: key }));
    await emailTeam({ ownerId: m.clerkUserId, template: 'meeting-follow', data, dedupeKey: key, alreadySent: [email], includeOwner: true });
    await audit(req, 'meeting.follow_up', m.id, `Notes from "${m.title}" sent`);
    res.status(201).json({ data: r });
  } catch (e) { next(e); }
};

export const postMeetingsByIdCancel: RequestHandler = async (req, res, next) => {
  try {
    const filter: Record<string, unknown> = { _id: idParam(req), status: { $ne: 'cancelled' } };
    if (!isStaff(req)) filter.clerkUserId = ownerOf(req); // a client can only cancel their own account's
    // Once it has started there is nothing left to call off, and an email saying so would only confuse people.
    const m = await Meeting.findOneAndUpdate({ ...filter, $nor: [{ status: 'confirmed', startsAt: { $lte: new Date() } }] }, { status: 'cancelled' }, { returnDocument: 'after' });
    if (!m) throw (await Meeting.exists(filter)) ? new HttpError(409, 'invalid_state', 'This meeting has already started, so it can’t be cancelled') : notFound('Meeting');
    if (isStaff(req)) {
      await audit(req, 'meeting.cancel', m.id, `Meeting "${m.title}" cancelled`);
      // A request with no time yet gets no email below, so this notice is how they hear.
      const note = { title: `${m.startsAt ? 'Meeting cancelled' : 'Meeting request closed'}: ${m.title}`, url: '/portal/meetings' };
      await pushNotification(m.clerkUserId, note, 'meetings');
      await pushToTeam(m.clerkUserId, note, 'meetings');
    } else {
      await teamEvent(req, m.clerkUserId, { kind: 'meeting_cancel', summary: `Cancelled the meeting: ${m.title}`, url: '/portal/meetings' });
      await notifyStaff({ title: 'Meeting cancelled by the client', body: m.startsAt ? `${m.title}, ${longDate(m.startsAt, 'America/Jamaica')} at ${clockTime(m.startsAt, 'America/Jamaica')}` : m.title, url: '/(app)/meetings' });
    }
    if (m.startsAt) {
      const { email } = await askedBy(m.clerkUserId, m);
      const data = meetingData(m); // the day it was on for them, not the UTC day
      if (email) await notify({ to: email, recipientId: m.clerkUserId, template: 'meeting-cancel', data, dedupeKey: `meeting-cancel-${m.id}` });
      await emailTeam({ ownerId: m.clerkUserId, template: 'meeting-cancel', data, dedupeKey: `meeting-cancel-${m.id}`, alreadySent: [email], includeOwner: true });
    }
    res.json({ data: m });
  } catch (e) { next(e); }
};

/** "Add to calendar": a signed link, so it works from an email without signing in. Always the meeting's current time. */
export const getMeetingCalendar: RequestHandler = async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const gone = (title: string, body: string) => sendPage(res, 404, { title, body, tone: 'warn' });
    if (!/^[a-f0-9]{24}$/i.test(id) || !pathSignatureValid(calendarPurpose(id), req.query.exp, req.query.sig)) return gone('This link has expired', 'Calendar links work until the day after the meeting.');
    const m = await Meeting.findById(id);
    if (!m || m.status !== 'confirmed' || !m.startsAt) return gone('This meeting isn’t happening', 'It was cancelled or doesn’t have a time. Reply to our email if that’s a surprise.');
    res.type('text/calendar; charset=utf-8').set({ 'Content-Disposition': 'inline; filename="hectyk-meeting.ics"', 'Cache-Control': 'private, no-store' }).send(calendarFile(m));
  } catch (e) { next(e); }
};
