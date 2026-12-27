import { z } from 'zod';
import { MASCOTS } from '../models/Work.js';
import { https } from './handover.js';

/** Request validation for routes/projects.ts. */
/** A client's New project brief (Frontend/src/dashboard/pages/NewProject.tsx). */
export const PROJECT_TYPES = ['Website', 'Web application', 'AI & automation', 'Improvements'] as const;
export const GOAL_MAX = 2000;
const short = (n: number) => z.string().trim().max(n).optional();
export const projectRequestSchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.enum(PROJECT_TYPES),
  goal: z.string().trim().min(15).max(GOAL_MAX),
  needs: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  site: short(300), budget: short(80), timeline: short(80),
  deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),
  refs: short(2000), upkeep: short(80),
  files: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
});

export const milestones = z.array(z.object({ title: z.string().trim().min(1).max(200), done: z.boolean().default(false) })).max(50);

/** Staff add a project: new work, a pitch, or (launched) a website that was finished before it was added here. */
export const projectCreateSchema = z.object({
  clerkUserId: z.string().min(1), name: z.string().trim().min(1).max(200), tierId: z.string().max(40).optional(), clientEmail: z.string().email().optional(),
  upkeep: z.enum(['hectyk', 'client']).optional(),
  milestones: milestones.default([]), status: z.enum(['pitch', 'onboarding', 'launched']).default('onboarding'),
  // A day's slack: the phone's date can be ahead of the server's.
  website: z.object({ url: https, launchedAt: z.coerce.date().refine((d) => d.getTime() < Date.now() + 864e5, 'The launch date can’t be in the future').optional() }).optional(),
}).refine((b) => (b.status === 'launched') === !!b.website, { path: ['website'], message: 'A finished website needs its address, and only a finished one has it' });

export const preferencesSchema = z.object({
  mascot: z.enum(MASCOTS),
  preferredName: z.string().trim().max(60),
  theme: z.enum(['light', 'dark', 'system']),
  motion: z.enum(['system', 'reduce', 'full']),
  text: z.union([z.literal(100), z.literal(115), z.literal(130)]),
  contrast: z.enum(['system', 'more']),
  links: z.boolean(),
  tourDone: z.boolean(),
  cookiesSeen: z.boolean(),
  emails: z.object({ updates: z.boolean(), meetings: z.boolean(), invoices: z.boolean(), newsletter: z.boolean() }).partial(),
  inbox: z.object({ updates: z.boolean(), meetings: z.boolean(), invoices: z.boolean(), newsletter: z.boolean() }).partial(),
}).partial();
