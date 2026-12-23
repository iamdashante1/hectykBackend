# Hectyk Backend — permanent rules

Scope: work only inside `Frontend/` and `Backend/`.

1. Auth is Clerk. No parallel password system. Role comes only from verified Clerk session claims (`middleware/auth.ts`).
2. Every protected route: `requireAuth` → role check → resource ownership/tenant check → operation. Never trust client-supplied
   user/org/project/invoice IDs or roles.
3. Validate all input with Zod; env is validated at startup (`config/env.ts`) and fails loudly.
4. Errors use the `{ error: { code, message } }` envelope via `lib/errors.ts`. No stack traces or driver errors in responses.
5. Financial and contractual data (proposals, contracts, invoices, payments) is server-authoritative, versioned, and never
   silently mutated once issued. Payment/signature status only changes via verified provider webhooks.
6. Email is sent only from the server (Resend), idempotently; "accepted by Resend" ≠ "delivered":
   delivery comes from `POST /api/webhooks/resend` (`services/emailEvents.ts`). Everything is from support@hectyk.com, except emails signed by
   Dashante (`PERSONAL` in `services/email.ts`), which are from dashante@hectyk.com. Send with `notify()`, so it shows in the app's Emails screen.
7. Private files: private storage + short-lived signed access; never permanent public URLs.
8. Never fake provider results. Unconfigured provider → documented boundary and an honest error.
9. Structure: `routes/ controllers/ services/ models/ schemas/` per feature; no giant route files.

Commands: `npm run dev` · `npm run typecheck` · `npm run lint` (oxlint, `.oxlintrc.json`: no errors allowed) · `npm test` · `npm run build`
