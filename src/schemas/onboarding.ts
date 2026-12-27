import { z } from 'zod';

/**
 * Onboarding and project-details answers. The portal saves every answer as a string (multi-choice joined with "|"),
 * keyed by field id (Frontend/src/dashboard/lib/onboardingSteps.ts). Known fields are typed with the same limits the
 * form enforces (text 500, long text 1500); unknown keys are still accepted inside the old caps so a newer form never
 * has its autosave refused. Formats that a half-typed value would fail (email) are checked only on submit.
 */
type Kind = 'text' | 'area' | 'choice' | 'chips' | 'date' | 'meta';
const KINDS: Record<string, Kind> = {
  // goals / requirements (depend on the service chosen)
  siteKind: 'choice', kind: 'choice', goals: 'chips', audience: 'area', migrate: 'choice', process: 'area', problem: 'area', outcome: 'area',
  appIdea: 'area', users: 'chips', appProblem: 'area', problemOpen: 'area', success: 'area', tried: 'area', challenges: 'area',
  objectives: 'area', areas: 'chips', pages: 'chips', features: 'chips', integrations: 'text', content: 'choice', priorities: 'chips',
  tools: 'chips', oversight: 'choice', constraints: 'area', appFeatures: 'chips', platforms: 'choice', dataNotes: 'area',
  // business
  service: 'choice', org: 'text', industry: 'text', industryOther: 'text', desc: 'area', site: 'text', contact: 'text', email: 'text',
  location: 'text', city: 'text',
  area: 'text', profiles: 'text', targetDate: 'date',
  // brand
  guidelines: 'choice', colours: 'text', tone: 'choice', admire: 'area', avoid: 'area',
  // communication
  channel: 'choice', meet: 'choice', meetTool: 'choice', meetPlace: 'text', tz: 'text', avail: 'chips', cc: 'text',
  // progress bookkeeping: comma-separated step keys
  _done: 'meta', _skipped: 'meta',
};

const byKind: Record<Kind, z.ZodType<string>> = {
  text: z.string().max(500),
  area: z.string().max(1500),
  choice: z.string().max(200),
  chips: z.string().max(2000),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2027-03-01'),
  meta: z.string().max(500).regex(/^[a-zA-Z0-9_,-]*$/, 'Invalid progress value'),
};
const unknownValue = z.string().max(2000);
const KEY = /^[a-zA-Z0-9_-]{1,60}$/;

export const answersSchema = (maxKeys: number) =>
  z.record(z.string(), z.string()).superRefine((a, ctx) => {
    const keys = Object.keys(a);
    if (keys.length > maxKeys) ctx.addIssue({ code: 'custom', message: 'Too many answers' });
    for (const k of keys) {
      if (!KEY.test(k)) { ctx.addIssue({ code: 'custom', path: [k], message: 'Invalid field name' }); continue; }
      const kind = KINDS[k];
      const r = (kind ? byKind[kind] : unknownValue).safeParse(a[k]);
      if (!r.success) ctx.addIssue({ code: 'custom', path: [k], message: r.error.issues[0]?.message ?? 'Invalid value' });
    }
  });

export const onboardingSaveSchema = z.object({ step: z.number().int().min(0).max(50), answers: answersSchema(80) });
export const detailsSaveSchema = z.object({ answers: answersSchema(60) });

/**
 * What onboarding asks now (Frontend/src/dashboard/lib/onboardingSteps.ts buildSteps): business name, what it does, the
 * first two required goal questions for the service, an optional target date and how they like to meet. The project
 * type is not asked (Website unless set), and contact name and email come from the account, filled in on submit.
 */
export const SERVICE_DEFAULT = 'Website';
/** The required goal questions per service label: keep in step with GOALS in onboardingSteps.ts. A website's `siteKind` is asked too, but not refused here: people who began before it was asked can still finish. */
export const GOAL_REQUIRED: Record<string, [string, string][]> = {
  Website: [['kind', 'new website or redesign'], ['goals', 'main goals']],
  'Web application': [['appIdea', 'what the application is'], ['users', 'who will use it']],
  'AI & automation': [['process', 'the current process'], ['problem', 'the problem with it']],
  'Strategy & consulting': [['challenges', 'current challenges'], ['objectives', 'business objectives']],
  'Not sure yet': [['problemOpen', 'the problem or opportunity'], ['success', 'what success looks like']],
};
const BASE_REQUIRED: [string, string][] = [['org', 'business name'], ['desc', 'what the business does']];
const MEET_REQUIRED: [string, string] = ['meet', 'how you like to meet'];

/** Required on submit (enforced here, not just in the form), with a readable label for the error. */
export function requiredAnswers(service: string | undefined): [string, string][] {
  return [...BASE_REQUIRED, ...(GOAL_REQUIRED[service?.trim() || SERVICE_DEFAULT] ?? GOAL_REQUIRED[SERVICE_DEFAULT]!), MEET_REQUIRED];
}
const emailFormat = z.string().trim().email();

/** Missing or malformed answers that block submission, as readable labels. Contact and email are not asked: the server fills them from the account. */
export function submitProblems(get: (k: string) => string | undefined): string[] {
  const out = requiredAnswers(get('service')).filter(([k]) => !get(k)?.trim()).map(([, label]) => label);
  const email = get('email');
  if (email?.trim() && !emailFormat.safeParse(email).success) out.push('a valid contact email');
  return out;
}
