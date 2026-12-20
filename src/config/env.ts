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
  EMAIL_FROM: z.string().optional(),
  EMAIL_REPLY_TO: z.string().optional(),
  // WiPay (payments, hosted card checkout). Unset => invoice checkout returns 503 "not configured"; nothing is faked.
  WIPAY_ACCOUNT_NUMBER: z.string().regex(/^\d+$/).optional(),
  // Used only to verify the response hash. Never sent to the browser. Sandbox key is "123".
  WIPAY_API_KEY: z.string().optional(),
  WIPAY_ENVIRONMENT: z.enum(['sandbox', 'live']).default('sandbox'),
  // WiPay processing platform (not the customer's country): BB, GD, GY, JM or TT.
  WIPAY_COUNTRY_CODE: z.enum(['BB', 'GD', 'GY', 'JM', 'TT']).default('JM'),
  // Who pays the card fee: the invoice total stays exact when the merchant absorbs it.
  WIPAY_FEE_STRUCTURE: z.enum(['customer_pay', 'merchant_absorb', 'split']).default('merchant_absorb'),
  // WiPay WAPI key (Developer page > WAPI Keys, scope wapi-transactions-retrieve; verified business accounts only), format
  // wapi_{live|test}_{kid}_{secret}. Lets the server confirm a payment with WiPay when the customer never came back from
  // checkout. Unset => that reconciliation job stays off (logged at startup); nothing is assumed paid.
  WIPAY_WAPI_KEY: z.string().regex(/^wapi_(live|test)_[a-f0-9]{18}_[a-f0-9]{64}$/, 'Expected wapi_{live|test}_{kid}_{secret}').optional(),
  // Extra browser origins allowed to call the API besides APP_URL (comma-separated), e.g. a staging or preview site.
  CORS_ORIGINS: z.string().optional().transform((v) => (v ?? '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean))
    .pipe(z.array(z.string().url('CORS_ORIGINS must be comma-separated URLs'))),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Background jobs (reminders, payment reconciliation). Safe on several instances (a database lease picks one runner);
  // set to false to keep an instance from ever running them.
  JOBS_ENABLED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  // The public origin of THIS API (WiPay redirects the customer's browser back to it), e.g. https://api.hectyk.com
  API_PUBLIC_URL: z.string().url().optional(),
  // Cloudinary (private client files).
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  // Where the internal "new inquiry" email links to; falls back to the portal's staff area (/portal/staff).
  ADMIN_URL: z.string().url().optional(),
  // Promise shown in the auto-reply (e.g. "two business days"). Unset => the auto-reply is not sent: we never invent one.
  INQUIRY_RESPONSE_WINDOW: z.string().max(60).optional(),
  // Whether the client portal (website /portal) is live. While it isn't, emails and redirects avoid portal links, clients can
  // exist without an account, and invoices are paid through signed pay links instead of the portal checkout.
  PORTAL_ENABLED: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // Signs invoice pay links (/api/pay/:id?t=...). Falls back to CLERK_SECRET_KEY so links work without extra setup.
  PAY_LINK_SECRET: z.string().min(16).optional(),
}).superRefine((v, ctx) => {
  // A live key can't call the sandbox host and vice versa (WiPay docs); catch the mismatch at boot, not at the first lookup.
  if (v.WIPAY_WAPI_KEY && v.WIPAY_WAPI_KEY.startsWith('wapi_live_') !== (v.WIPAY_ENVIRONMENT === 'live'))
    ctx.addIssue({ code: 'custom', path: ['WIPAY_WAPI_KEY'], message: `A ${v.WIPAY_WAPI_KEY.split('_')[1]} key does not match WIPAY_ENVIRONMENT=${v.WIPAY_ENVIRONMENT}` });
  if (v.NODE_ENV !== 'production') return;
  for (const k of ['CLERK_PUBLISHABLE_KEY', 'CLERK_SECRET_KEY'] as const)
    if (!v[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required in production` });
  // WiPay sends the customer back to this address; without it card payments can never be confirmed.
  if (v.WIPAY_ACCOUNT_NUMBER && !v.API_PUBLIC_URL) ctx.addIssue({ code: 'custom', path: ['API_PUBLIC_URL'], message: 'API_PUBLIC_URL is required in production when WiPay is configured' });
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
export const env = parsed.data;
