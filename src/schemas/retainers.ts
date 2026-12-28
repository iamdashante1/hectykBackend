import { z } from 'zod';
import { RETAINER_STATUSES } from '../models/Retainer.js';

const line = z.object({ description: z.string().trim().min(1).max(300), quantity: z.number().int().min(1).max(10_000), unitAmount: z.number().int().min(0), plan: z.boolean().optional() });

export const retainerCreate = z.object({
  clientId: z.string().min(1).max(100),
  clientName: z.string().trim().min(1).max(120),
  clientEmail: z.string().trim().toLowerCase().email().max(254),
  title: z.string().trim().min(1).max(200),
  projectId: z.string().max(40).optional(),
  lines: z.array(line).min(1).max(20),
  dayOfMonth: z.number().int().min(1).max(28),
  dueDays: z.number().int().min(1).max(60).default(14),
  status: z.enum(['active', 'paused']).default('paused'),
});

export const retainerPatch = z.object({
  clientName: z.string().trim().min(1).max(120).optional(),
  clientEmail: z.string().trim().toLowerCase().email().max(254).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  lines: z.array(line).min(1).max(20).optional(),
  dayOfMonth: z.number().int().min(1).max(28).optional(),
  dueDays: z.number().int().min(1).max(60).optional(),
  status: z.enum(RETAINER_STATUSES).optional(),
});

export const retainerQuery = z.object({ clientId: z.string().max(100).optional(), status: z.enum(RETAINER_STATUSES).optional() });
