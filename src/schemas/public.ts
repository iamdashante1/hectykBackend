import { z } from 'zod';

export const INQUIRY_SUBJECTS = ['general', 'website', 'ai', 'strategy', 'partnership', 'existing', 'other'] as const;
/** "How did you hear about us?" on the contact form. The website and the app keep their own labels for these. */
export const INQUIRY_SOURCES = ['google', 'ai', 'instagram', 'whatsapp', 'referral', 'website', 'other'] as const;
export const inquirySchema = z.object({
  subject: z.enum(INQUIRY_SUBJECTS).optional(), // optional so older forms keep working
  source: z.enum(INQUIRY_SOURCES).optional(),
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254),
  message: z.string().trim().min(10).max(5000),
  consent: z.literal(true),
  ref: z.string().max(40).optional().catch(undefined), // the link they came by (services/referrals.ts); a wrong one is ignored
});
export const newsletterSchema = z.object({ email: z.string().trim().email().max(254) });

// ---- moved from routes/public.ts ----
// Crash reports from the browser's error boundary. Logged only: the reference on the user's screen can be
// searched in the logs. Never stores user data; bodies are tiny and strictly validated.
export const clientErrorSchema = z.object({
  reference: z.string().regex(/^HX-[0-9A-F]{8}$/),
  message: z.string().max(500),
  path: z.string().max(300),
  component: z.string().max(200).optional(),
});
