import { z } from 'zod';
import { MASCOTS } from '../models/Work.js';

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
  refs: short(2000),
  files: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
});

export const milestones = z.array(z.object({ title: z.string().trim().min(1).max(200), done: z.boolean().default(false) })).max(50);

export const preferencesSchema = z.object({
  mascot: z.enum(MASCOTS),
  preferredName: z.string().trim().max(60),
  theme: z.enum(['light', 'dark', 'system']),
  motion: z.enum(['system', 'reduce', 'full']),
  text: z.union([z.literal(100), z.literal(115), z.literal(130)]),
  contrast: z.enum(['system', 'more']),
  links: z.boolean(),
  tourDone: z.boolean(),
  emails: z.object({ updates: z.boolean(), meetings: z.boolean(), invoices: z.boolean(), newsletter: z.boolean() }).partial(),
  inbox: z.object({ updates: z.boolean(), meetings: z.boolean(), invoices: z.boolean(), newsletter: z.boolean() }).partial(),
}).partial();
