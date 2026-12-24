// Runs before every test file. Tests must never reach real providers, whatever the developer's .env contains:
// a blank value counts as "not set" (config/env.ts), and dotenv never overrides a variable that already exists.
process.env.RESEND_API_KEY = '';
process.env.EMAIL_FROM = '';
// Same for storage and payments: a test that needs a provider configured sets it itself.
for (const k of ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'API_PUBLIC_URL', 'CLERK_WEBHOOK_SIGNING_SECRET', 'RESEND_WEBHOOK_SECRET', 'CLERK_SECRET_KEY']) process.env[k] = '';
