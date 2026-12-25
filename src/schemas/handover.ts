import { z } from 'zod';

/** Request validation for routes/handover.ts. */
export const https = z.string().url().max(300).refine((u) => /^https:\/\//i.test(u), 'Must start with https://');

export const putSchema = z.object({
  // null clears it; left out, it stays
  liveUrl: https.nullable().optional(), launchedAt: z.coerce.date().nullable().optional(), maintenanceNote: z.string().trim().max(1000).nullable().optional(),
  checklist: z.array(z.object({ title: z.string().trim().min(1).max(200), owner: z.enum(['team', 'client']), done: z.boolean().default(false) })).max(40).default([]),
  updatedAt: z.coerce.date().nullable().optional(), // the copy being edited (null: there was none). Left out, it isn't checked
  guides: z.array(z.object({ title: z.string().trim().min(1).max(200), url: https })).max(20).default([]),
});
