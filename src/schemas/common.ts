import { z } from 'zod';

const known = (test: () => unknown) => { try { test(); return true; } catch { return false; } };

/** A time zone or currency the server can really format: a wrong one would only fail later, when an email is written. */
export const timezone = z.string().max(60).refine((tz) => tz.length > 1 && known(() => new Intl.DateTimeFormat('en', { timeZone: tz })), 'Unknown time zone');
export const currency = z.string().regex(/^[A-Za-z]{3}$/, 'Use a three-letter currency code, like JMD');
