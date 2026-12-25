import { z } from 'zod';
import { currency } from './common.js';

/** Request validation for routes/invoices.ts. */
export const createSchema = z.object({
  clerkUserId: z.string().min(1),
  clientName: z.string().min(1).max(120),
  clientEmail: z.string().email(),
  currency,
  dueDate: z.coerce.date().optional(),
  lineItems: z.array(z.object({ description: z.string().min(1).max(300), quantity: z.number().int().min(1).max(10_000), unitAmount: z.number().int().min(0) })).min(1).max(50),
});
