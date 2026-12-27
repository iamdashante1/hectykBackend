import type { HydratedDocument, InferSchemaType } from 'mongoose';
import { portalLink } from '../lib/links.js';
import { apiUrl, hashToken, linkSigningReady, signPath } from '../lib/tokens.js';
import type { Meeting } from '../models/Desk.js';

/** What a meeting looks like in emails and calendars, in one place (controllers/desk.ts and jobs/meetingReminders.ts). */
export type MeetingDoc = HydratedDocument<InferSchemaType<typeof Meeting.schema>>;
const KIND = { video: 'Video call', phone: 'Phone call', 'in-person': 'In person' } as const;
const DAY = 864e5;
const zone = (m: MeetingDoc) => m.timezone || 'America/Jamaica';
const endOf = (m: MeetingDoc) => m.startsAt!.getTime() + (m.durationMinutes ?? 30) * 60_000;

/** "Google Meet", "Zoom"… from the link, or the kind of meeting. */
export function meetingFormat(m: MeetingDoc): string {
  const host = m.link ? new URL(m.link).hostname : '';
  const on = (d: string) => host === d || host.endsWith(`.${d}`);
  if (on('meet.google.com')) return 'Google Meet';
  if (on('zoom.us')) return 'Zoom';
  if (on('teams.microsoft.com') || on('teams.live.com')) return 'Microsoft Teams';
  return m.link ? KIND.video : KIND[m.kind];
}

export const calendarPurpose = (id: string) => `meeting-calendar:${id}`;

/** Signed, so clients without an account can use it. Works until a day after the meeting. Undefined when there is nothing to add. */
export function calendarUrl(m: MeetingDoc): string | undefined {
  if (m.status !== 'confirmed' || !m.startsAt || endOf(m) < Date.now() || !linkSigningReady()) return undefined;
  const q = new URLSearchParams(signPath(calendarPurpose(m.id), Math.ceil((endOf(m) + DAY - Date.now()) / 1000)));
  return apiUrl(`/api/meeting-calendar/${m.id}?${q}`) ?? undefined;
}

export const longDate = (d: Date, timeZone: string) => new Intl.DateTimeFormat('en', { dateStyle: 'full', timeZone }).format(d);
export const clockTime = (d: Date, timeZone: string) => new Intl.DateTimeFormat('en', { timeStyle: 'short', timeZone }).format(d);

/** Values for every meeting email. Needs a start time. */
export function meetingData(m: MeetingDoc): Record<string, string> {
  const tz = zone(m), at = m.startsAt!;
  const part = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en', { ...o, timeZone: tz }).format(at);
  return {
    meeting_title: m.title, meeting_date: longDate(at, tz), meeting_time: clockTime(at, tz), timezone: tz === 'America/Jamaica' ? 'Jamaica time' : tz,
    meeting_month: part({ month: 'short' }).toUpperCase(), meeting_day: part({ day: 'numeric' }),
    ...(m.durationMinutes ? { duration: `${m.durationMinutes} minutes` } : {}),
    meeting_format: meetingFormat(m), dashboard_url: portalLink('/meetings', m.clerkUserId),
    meeting_url: m.link ?? '', calendar_url: calendarUrl(m) ?? '',
  };
}

/** One confirmation per time and link: adding or changing the link sends it again, saving the same details doesn't. */
export const confirmKey = (m: MeetingDoc) => `meeting-confirm-${m.id}-${m.startsAt!.getTime()}${m.link ? `-${hashToken(m.link).slice(0, 10)}` : ''}`;

const stamp = (t: number) => new Date(t).toISOString().replace(/[-:]|\.\d{3}/g, '');
const text = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');
/** Calendar lines hold 75 bytes at most; longer ones continue after a line break and a space. */
function fold(line: string) {
  let out = '', size = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (size + n > 75) { out += '\r\n '; size = 1; }
    out += ch; size += n;
  }
  return out;
}

/** The meeting as a calendar file (RFC 5545). Times are in UTC, so every calendar shows them in its own time zone. */
export function calendarFile(m: MeetingDoc): string {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Hectyk//Meetings//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:meeting-${m.id}@hectyk.com`, // the same for every version, so a moved meeting replaces the old entry
    `SEQUENCE:${Math.floor(m.updatedAt.getTime() / 1000)}`,
    `DTSTAMP:${stamp(m.updatedAt.getTime())}`, `DTSTART:${stamp(m.startsAt!.getTime())}`, `DTEND:${stamp(endOf(m))}`,
    `SUMMARY:${text(`${m.title} (Hectyk)`)}`,
    `LOCATION:${text(m.link || meetingFormat(m))}`,
    ...(m.link ? [`DESCRIPTION:${text(`Join: ${m.link}`)}`, `URL:${m.link}`] : []),
    'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${text(m.title)}`, 'TRIGGER:-PT15M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ].map(fold).join('\r\n') + '\r\n';
}
