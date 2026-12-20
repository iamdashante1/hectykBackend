import { z } from 'zod';
import { EXPENSE_CATEGORIES, NOTE_KINDS } from '../models/Admin.js';

/** Request validation for routes/admin.ts. */
export const date = z.coerce.date();

export const clientBody = z.object({
  name: z.string().trim().min(1).max(120), email: z.string().trim().email().max(254).optional().or(z.literal('')),
  phone: z.string().trim().max(40).optional(), company: z.string().trim().max(120).optional(), notes: z.string().trim().max(2000).optional(),
});

// ---------- client notes, call log, reminders ----------
export const noteBody = z.object({ kind: z.enum(NOTE_KINDS).default('note'), body: z.string().trim().min(1).max(4000), remindAt: date.nullable().optional() });

// ---------- expenses ----------
export const expenseBody = z.object({
  date, amount: z.number().int().min(0).max(1e12), currency: z.string().length(3).default('JMD'),
  category: z.enum(EXPENSE_CATEGORIES).default('other'), vendor: z.string().trim().max(120).optional(),
  note: z.string().trim().max(1000).optional(), projectId: z.string().max(40).optional(), fileId: z.string().max(40).optional(),
});

// ---------- newsletter ----------
export const issueBody = z.object({
  subject: z.string().trim().min(3).max(150), headline: z.string().trim().min(3).max(150), body: z.string().trim().min(20).max(10_000),
  ctaLabel: z.string().trim().max(40).optional().or(z.literal('')), ctaUrl: z.string().trim().url().max(500).refine((u) => /^https:\/\//i.test(u), 'Must start with https://').optional().or(z.literal('')),
}).refine((b) => !!b.ctaLabel === !!b.ctaUrl, 'Give the button both a label and a link, or neither');

export const taskBody = z.object({
  title: z.string().trim().min(1).max(200), notes: z.string().trim().max(4000).optional(),
  projectId: z.string().max(40).nullable().optional(), milestoneIndex: z.number().int().min(0).max(49).nullable().optional(),
  clientId: z.string().max(100).nullable().optional(), dueAt: date.nullable().optional(),
});

export const expoToken = z.string().regex(/^Expo(nent)?PushToken\[[^\]]{10,100}\]$/, 'Not an Expo push token');
