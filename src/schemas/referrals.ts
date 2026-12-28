import { z } from 'zod';
import { objectId } from '../lib/access.js';

export const claimBody = z.object({ code: z.string().max(40) }).strict();
/** Who introduced them, and who they are: a lead, or at least a name and an address. */
export const referralBody = z.object({
  referrerId: z.string().min(1).max(100), inquiryId: objectId.optional(),
  name: z.string().trim().min(1).max(120).optional(), email: z.string().trim().toLowerCase().email().max(254).optional(),
}).strict().refine((b) => b.inquiryId || b.email, { path: ['email'], message: 'Choose the lead, or type their email' });
export const quietBody = z.object({ on: z.boolean() }).strict();
export const closeBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
/** Which line of a monthly plan is the plan. Neither: none of them is. */
export const planBody = z.object({ retainerId: objectId.optional(), line: z.number().int().min(0).max(19).optional() }).strict().refine((b) => !b.retainerId === (b.line === undefined), { path: ['line'], message: 'Choose the line' });
