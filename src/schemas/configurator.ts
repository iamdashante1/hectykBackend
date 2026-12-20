import { z } from 'zod';

/** What a visitor tells us about their project. Every field has a default so a partial configuration is still valid. */
export const answersSchema = z.object({
  businessType: z.string().trim().max(120).optional(),
  project: z.enum(['new', 'redesign']).default('new'),
  pages: z.number().int().min(1).max(200).default(5),
  content: z.enum(['ready', 'partial', 'none']).default('ready'),
  migrationPages: z.number().int().min(0).max(500).default(0),
  forms: z.number().int().min(0).max(20).default(1),
  complexForms: z.boolean().default(false),
  booking: z.enum(['none', 'embed', 'custom']).default('none'),
  languages: z.number().int().min(1).max(10).default(1),
  integrations: z.number().int().min(0).max(20).default(0),
  store: z.boolean().default(false),
  accounts: z.boolean().default(false),
  payments: z.boolean().default(false),
  ai: z.boolean().default(false),
  multiSite: z.boolean().default(false),
  seo: z.enum(['basic', 'advanced']).default('basic'),
  analytics: z.enum(['basic', 'advanced']).default('basic'),
  teamTraining: z.boolean().default(false),
  timeline: z.enum(['flexible', 'soon', 'urgent']).default('flexible'),
  budget: z.enum(['under-40k', '40-80k', '80-150k', '150k-plus']).optional(),
});
export type Answers = z.infer<typeof answersSchema>;

export const itemsSchema = z.array(z.object({ id: z.string().min(1).max(60), qty: z.number().int() })).max(30).default([]);
