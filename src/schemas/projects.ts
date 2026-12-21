import { z } from 'zod';
import { MASCOTS } from '../models/Work.js';

/** Request validation for routes/projects.ts. */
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
  emails: z.object({ updates: z.boolean(), meetings: z.boolean(), invoices: z.boolean() }).partial(),
  inbox: z.object({ updates: z.boolean(), meetings: z.boolean(), invoices: z.boolean() }).partial(),
}).partial();
