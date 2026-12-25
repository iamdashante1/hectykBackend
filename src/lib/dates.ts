/**
 * Dates as the studio and its clients see them. Two kinds, and mixing them up shows the wrong day in the evening:
 *  - a moment (issued, paid, due, valid until): shown as the day it is in Jamaica;
 *  - a calendar date somebody picked (review by, kickoff): stored as midnight UTC, so it is read back in UTC.
 */
const DAY = 864e5;
const BEHIND_UTC = 5 * 36e5; // Jamaica is UTC-5 all year

const long = (timeZone: string) => new Intl.DateTimeFormat('en', { dateStyle: 'long', timeZone });
const jamaica = long('America/Jamaica'), utc = long('UTC');
/** "24 December 2026" style, for a moment. */
export const day = (d: Date) => jamaica.format(d);
/** The same, for a picked calendar date. */
export const calendarDay = (d: Date) => utc.format(d);
/** 2026-12-24, for a moment. */
export const ymd = (d?: Date | null) => (d ? new Date(new Date(d).getTime() - BEHIND_UTC).toISOString().slice(0, 10) : '');

/** Midnight in Jamaica at the start of the day this moment falls on. */
export const startOfDay = (d: Date) => new Date(Math.floor((d.getTime() - BEHIND_UTC) / DAY) * DAY + BEHIND_UTC);
/** Something due or valid until a day lasts to the end of it: true from the next midnight in Jamaica. */
export const dayIsOver = (d: Date, now = new Date()) => d < startOfDay(now);
