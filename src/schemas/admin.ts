import { z } from 'zod';
import { EXPENSE_CATEGORIES, NOTE_KINDS } from '../models/Admin.js';
import { currency } from './common.js';
import { AUDIENCES, NEWSLETTER_HOSTS } from '../models/Subscriber.js';

/** Request validation for routes/admin.ts. */
export const date = z.coerce.date();

export const clientBody = z.object({
  name: z.string().trim().min(1).max(120), email: z.string().trim().email().max(254).optional().or(z.literal('')),
  phone: z.string().trim().max(40).optional(), company: z.string().trim().max(120).optional(), notes: z.string().trim().max(2000).optional(),
});

// ---------- client notes, call log, reminders ----------
// ---------- leads added by hand ----------
const leadFields = {
  name: z.string().trim().min(1).max(120), email: z.string().trim().toLowerCase().email().max(254).nullable().optional(), phone: z.string().trim().max(40).nullable().optional(),
  company: z.string().trim().max(120).nullable().optional(), message: z.string().trim().max(5000).nullable().optional(), partnerName: z.string().trim().max(120).nullable().optional(), followUpAt: date.nullable().optional(),
  consent: z.literal(true).optional(), // someone else gave us their details, and they agreed to hear from us. Missing: not confirmed
};
export const leadBody = z.object({ ...leadFields, origin: z.enum(['contacted_us', 'referral', 'partner']) }).strict()
  .refine((b) => b.email || b.phone, { path: ['phone'], message: 'Add a phone number or an email' })
  .refine((b) => b.origin !== 'partner' || b.partnerName, { path: ['partnerName'], message: 'Say which partner sent them' });
export const leadPatch = z.object({ ...leadFields, status: z.enum(['new', 'replied', 'converted', 'archived']), lostReason: z.string().trim().max(300).nullable() }).partial().strict().refine((b) => Object.keys(b).length, 'Nothing to change');

export const noteBody = z.object({ kind: z.enum(NOTE_KINDS).default('note'), body: z.string().trim().min(1).max(4000), remindAt: date.nullable().optional() });

// ---------- expenses ----------
export const expenseBody = z.object({
  date, amount: z.number().int().min(0).max(1e12), currency: currency.default('JMD'),
  category: z.enum(EXPENSE_CATEGORIES).default('other'), vendor: z.string().trim().max(120).nullable().optional(),
  note: z.string().trim().max(1000).nullable().optional(), projectId: z.string().max(40).nullable().optional(), fileId: z.string().max(40).nullable().optional(),
});
/** An edit: what's left out stays (never reset to a default), and null clears it. */
export const expensePatch = expenseBody.extend({ currency, category: z.enum(EXPENSE_CATEGORIES) }).partial();

// ---------- newsletter ----------
const words = (max: number) => z.string().trim().max(max).optional();
const link = z.string().trim().max(500).refine((u) => !u || (/^https:\/\/[^\s"'<>]+$/i.test(u) && URL.canParse(u)), 'Links must start with https://');
/** An issue as it is being written: anything can be missing. */
export const draftBody = z.object({
  subject: words(150), headline: words(150), body: words(20_000), preview: words(200),
  ctaLabel: words(40), ctaUrl: link.optional(),
  host: z.enum(NEWSLETTER_HOSTS).or(z.literal('')).optional(), hostLine: words(600),
  tipTitle: words(120), tipIntro: words(400), tipSteps: z.array(z.string().trim().max(400)).max(8).optional(),
  question: words(200), answer: words(4000),
  links: z.array(z.object({ title: z.string().trim().max(120), text: z.string().trim().max(300).default(''), url: link })).max(5).optional(),
  ask: words(200), ps: words(400), audience: z.enum(AUDIENCES).optional(),
});
export type Draft = z.infer<typeof draftBody>;
/** An issue that can be sent. */
export const issueBody = draftBody.superRefine((b, ctx) => {
  const need = (ok: unknown, path: string, message: string) => { if (!ok) ctx.addIssue({ code: 'custom', path: [path], message }); };
  need((b.subject?.length ?? 0) >= 3, 'subject', 'Add a subject line');
  need((b.headline?.length ?? 0) >= 3, 'headline', 'Add a headline');
  need((b.body?.length ?? 0) >= 20, 'body', 'Write at least a couple of sentences');
  need((b.body ?? '').split(/\n\s*\n/).every((p) => p.length <= 4000), 'body', 'One paragraph is too long: add a blank line somewhere in it');
  need(!!b.ctaLabel === !!b.ctaUrl, 'ctaUrl', 'Give the button both a label and a link, or neither');
  need(!!b.tipTitle === !!b.tipSteps?.some(Boolean), 'tipTitle', 'Give the steps a title, and at least one step');
  need(!!b.question === !!b.answer, 'answer', 'Give the question an answer, or leave both empty');
  need((b.links ?? []).every((l) => !!l.title === !!l.url), 'links', 'Give each link a title and an address');
});
export const scheduleBody = z.object({ sendAt: date.refine((d) => d.getTime() > Date.now() + 60_000, 'Pick a time in the future').refine((d) => d.getTime() < Date.now() + 366 * 864e5, 'Pick a time within a year') });

export const taskBody = z.object({
  title: z.string().trim().min(1).max(200), notes: z.string().trim().max(4000).optional(),
  projectId: z.string().max(40).nullable().optional(), milestoneIndex: z.number().int().min(0).max(49).nullable().optional(),
  clientId: z.string().max(100).nullable().optional(), dueAt: date.nullable().optional(),
});

export const expoToken = z.string().regex(/^Expo(nent)?PushToken\[[^\]]{10,100}\]$/, 'Not an Expo push token');
