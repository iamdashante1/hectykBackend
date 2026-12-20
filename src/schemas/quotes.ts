import { z } from 'zod';
import { answersSchema } from '../schemas/configurator.js';

/** Request validation for routes/quotes.ts. */
export const requestSchema = z.object({
  tierId: z.string().min(1).max(40),
  items: z.array(z.object({ id: z.string().min(1).max(60), qty: z.number().int() })).max(30).default([]),
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254),
  message: z.string().trim().max(3000).optional(),
  consent: z.literal(true),
  // Configurator extras, all optional so the plain add-on quote keeps working.
  answers: answersSchema.optional(),
  growthModule: z.string().max(20).optional(),
  carePlanId: z.string().max(40).optional(),
  catalogVersion: z.number().int().optional(),
  idempotencyKey: z.string().min(8).max(80).optional(),
});
