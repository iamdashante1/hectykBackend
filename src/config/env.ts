import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4100),
  APP_URL: z.string().url().default('http://localhost:5173'),
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  // Clerk: required in production; optional in development so the API can boot before keys exist.
  CLERK_PUBLISHABLE_KEY: z.string().optional(),
  CLERK_SECRET_KEY: z.string().optional(),
  CLERK_WEBHOOK_SIGNING_SECRET: z.string().optional(),
  // Resend: only needed once email sending is enabled.
  RESEND_API_KEY: z.string().optional(),
  // Who emails come from. The few that are personally from Dashante have their own sender (services/email.ts).
  EMAIL_FROM: z.string().default('Hectyk <support@hectyk.com>'),
  EMAIL_REPLY_TO: z.string().optional(),
  // Signs what Resend tells us about delivery (POST /api/webhooks/resend). Shown on the webhook's page in Resend.
  RESEND_WEBHOOK_SECRET: z.string().startsWith('whsec_').optional(),
  // Extra browser origins allowed to call the API besides APP_URL (comma-separated), e.g. a staging or preview site.
  CORS_ORIGINS: z.string().optional().transform((v) => (v ?? '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean))
    .pipe(z.array(z.string().url('CORS_ORIGINS must be comma-separated URLs'))),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Background jobs (reminders). Safe on several instances (a database lease picks one runner);
  // set to false to keep an instance from ever running them.
  JOBS_ENABLED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  // The public origin of THIS API (newsletter unsubscribe links point at it), e.g. https://api.hectyk.com
  API_PUBLIC_URL: z.string().url().optional(),
  // Cloudinary (private client files).
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  // Where the internal "new inquiry" email links to; falls back to the portal's staff area (/portal/staff).
  ADMIN_URL: z.string().url().optional(),
  // Promise shown in the auto-reply (e.g. "two business days"). Unset => the auto-reply is not sent: we never invent one.
  INQUIRY_RESPONSE_WINDOW: z.string().max(60).optional(),
  // The feedback form (https). Set it and clients are asked, once, two weeks after their launch date. Unset => nobody is asked.
  FEEDBACK_URL: z.string().url().startsWith('https://').optional(),
  // Netlify's build hook for the website (jobs/siteRebuild.ts). Secret: whoever has it can start builds. Unset => no automatic rebuilds.
  NETLIFY_BUILD_HOOK: z.string().url().startsWith('https://api.netlify.com/build_hooks/').optional(),
  // Whether the client portal (website /portal) is live. While it isn't, emails and redirects avoid portal links, clients can
  // exist without an account.
  PORTAL_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // Signs newsletter unsubscribe links. Falls back to CLERK_SECRET_KEY so links work without extra setup.
  PAY_LINK_SECRET: z.string().min(16).optional(),
  // How many proxies sit in front of the API (Railway puts one there). Express then reads the client's real IP from
  // X-Forwarded-For, so rate limits apply per visitor, not to everyone at once. Unset: 1 in production, none elsewhere.
  // 'false' or '0' turns it off.
  TRUST_PROXY: z.string().regex(/^(\d+|true|false)$/).optional(),
}).superRefine((v, ctx) => {
  if (v.NODE_ENV !== 'production') return;
  for (const k of ['CLERK_PUBLISHABLE_KEY', 'CLERK_SECRET_KEY'] as const)
    if (!v[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required in production` });
  if (v.API_PUBLIC_URL && !v.API_PUBLIC_URL.startsWith('https://')) ctx.addIssue({ code: 'custom', path: ['API_PUBLIC_URL'], message: 'API_PUBLIC_URL must be https in production' });
  // Clerk webhooks are how welcome emails and account deletion reach us.
  if (!v.CLERK_WEBHOOK_SIGNING_SECRET) console.warn('CLERK_WEBHOOK_SIGNING_SECRET is not set: welcome emails and account-deletion cleanup are off');
});

// A blank line in .env (KEY=) means "not set", not an empty string that fails URL/enum checks.
const parsed = schema.safeParse(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== '')));
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  for (const i of parsed.error.issues) console.error(`  - ${i.path.join('.')}: ${i.message}`);
  process.exit(1);
}
const trustProxy = (v: string | undefined, prod: boolean): number | false => {
  if (v === undefined) return prod ? 1 : false;
  if (v === 'false' || v === '0') return false;
  return v === 'true' ? 1 : Number(v);
};
export const env = { ...parsed.data, TRUST_PROXY: trustProxy(parsed.data.TRUST_PROXY, parsed.data.NODE_ENV === 'production') };
