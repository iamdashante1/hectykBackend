import { z } from 'zod';
import { https } from './handover.js';

/** Request validation for POST /projects/:id/emails: which email, and the words only a person can supply. */
const short = z.string().trim().min(1).max(200);
const date = z.coerce.date();
const timezone = z.string().max(60).refine((tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }, 'Unknown time zone').default('America/Jamaica');

export const projectEmailSchema = z.discriminatedUnion('template', [
  z.object({ template: z.literal('kickoff'), startDate: date, needs: z.array(short).max(10).default([]) }).strict(),
  z.object({ template: z.literal('design-review'), deliverable: short, previewUrl: https, reviewBy: date.optional() }).strict(),
  z.object({ template: z.literal('design-approved'), deliverable: short, approvedBy: short, approvedOn: date.optional(), nextPhase: short.optional() }).strict(),
  z.object({ template: z.literal('revision'), deliverable: short, summary: z.string().trim().min(1).max(1000) }).strict(),
  z.object({ template: z.literal('timeline'), dateName: short.default('Launch'), previousDate: date, updatedDate: date, reason: short.optional() }).strict(),
  z.object({ template: z.literal('final-review'), stagingUrl: https }).strict(),
  z.object({ template: z.literal('maintenance'), startsAt: date, endsAt: date, timezone, impact: short.default('Your website may be unavailable for a few minutes') }).strict(),
  z.object({ template: z.literal('thank-you') }).strict(),
  z.object({ template: z.literal('project-id') }).strict(),
]).superRefine((v, ctx) => {
  if (v.template === 'timeline' && v.previousDate.getTime() === v.updatedDate.getTime()) ctx.addIssue({ code: 'custom', path: ['updatedDate'], message: 'The date has not changed' });
  if (v.template === 'maintenance' && v.endsAt <= v.startsAt) ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'Must end after it starts' });
});

/** Which of our addresses staff want it to come from. Never free text. Left out: the email's usual one. */
export const senderSchema = z.enum(['support', 'dashante']).optional();
export type Sender = NonNullable<z.infer<typeof senderSchema>>;

/** These link to one project's page, or carry its ID, so they can't be sent without choosing the project. */
export const NEEDS_PROJECT = new Set<string>(['kickoff', 'design-review', 'design-approved', 'revision', 'timeline', 'project-id']);
/** POST /staff/emails/send: any of them to a chosen address, for a client's project or for someone who isn't in the app at all. */
export const directEmailSchema = z.object({
  to: z.string().trim().toLowerCase().email().max(254), mail: projectEmailSchema,
  clientId: z.string().min(1).max(100).optional(), projectId: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
  name: short.optional(), projectName: short.optional(), liveUrl: https.optional(), sender: senderSchema,
}).strict().superRefine((v, ctx) => {
  if (v.projectId) return;
  if (NEEDS_PROJECT.has(v.mail.template)) ctx.addIssue({ code: 'custom', path: ['projectId'], message: 'Choose the project this email is about' });
  else if (!v.projectName && v.mail.template !== 'maintenance') ctx.addIssue({ code: 'custom', path: ['projectName'], message: 'Say what the project is called' });
});
export type ProjectEmail = z.infer<typeof projectEmailSchema>;
