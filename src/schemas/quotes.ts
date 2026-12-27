import { z } from 'zod';
import { answersSchema } from '../schemas/configurator.js';

/** Who maintains the finished work: us, or the client's own team (Terms 12.7). */
const upkeep = z.enum(['hectyk', 'client']).optional();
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
  upkeep,
  carePlanId: z.string().max(40).optional(),
  catalogVersion: z.number().int().optional(),
  idempotencyKey: z.string().min(8).max(80).optional(),
});

// ---------- staff proposal builder (controllers/proposals.ts) ----------
const customLine = z.object({
  name: z.string().trim().min(1).max(200),
  unitPrice: z.number().int().min(0).max(100_000_000), // whole JMD
  qty: z.number().int().min(1).max(1000),
  billing: z.enum(['one-time', 'monthly']).default('one-time'),
});
const pricing = {
  tierId: z.string().min(1).max(40),
  items: z.array(z.object({ id: z.string().min(1).max(60), qty: z.number().int() })).max(30).default([]),
  customLines: z.array(customLine).max(20).default([]),
  discount: z.number().int().min(0).max(100_000_000).default(0),
  useOffer: z.boolean().optional(), // take the promo this client is entitled to; the server decides the amount
  growthModule: z.string().max(20).optional(),
  upkeep,
  notes: z.string().trim().max(3000).optional(),
  validUntil: z.coerce.date().optional(),
};
export const staffProposalSchema = z.object({
  ...pricing,
  title: z.string().trim().min(1).max(200),
  clientId: z.string().min(1).max(100).optional(),
  contact: z.object({ name: z.string().trim().min(1).max(120), email: z.string().trim().toLowerCase().email().max(254) }),
  carePlanId: z.string().max(40).optional(),
});
/** A new version or an edit to a draft one: anything left out is copied from the current version. */
export const versionSchema = z.object({
  tierId: pricing.tierId.optional(),
  items: pricing.items.removeDefault().optional(),
  customLines: pricing.customLines.removeDefault().optional(),
  discount: pricing.discount.removeDefault().optional(),
  useOffer: pricing.useOffer,
  growthModule: pricing.growthModule,
  upkeep,
  notes: z.string().trim().max(3000).nullable().optional(),
  validUntil: z.coerce.date().nullable().optional(),
  title: z.string().trim().min(1).max(200).optional(),
});
/** The public accept form (urlencoded). `terms`: the version of the Terms the page named. */
export const acceptFormSchema = z.object({ typedName: z.string().trim().min(2).max(120), agree: z.literal('yes'), terms: z.string().max(20).optional() });
