/**
 * Server-side corrections to designed templates whose copy is sample text (e.g. "Discovery is complete", "Rooms and About
 * pages"). `emails.js` stays verbatim; these replace only the hard-coded parts with data-driven ones, using the same block
 * types so the look is unchanged. Rule: real data enters ONLY through {{placeholders}} (the renderer escapes those);
 * literal strings here are fixed copy we wrote, never user input.
 */
type Block = unknown[];
export interface OverridableTemplate { subject: string; pre: string; req: string[]; opt: string[]; blocks: Block[] }
type Override = (t: OverridableTemplate, data: Record<string, string>) => OverridableTemplate;

/** The client-facing project phases, in order (matches the portal's PROJECT_PHASE labels). */
export const PHASES: [key: string, label: string][] = [
  ['onboarding', 'Onboarding'],
  ['design', 'Design and prototyping'],
  ['build', 'Development'],
  ['review', 'Review and testing'],
  ['launched', 'Launch and handover'],
];

const phaseSteps = (key: string | undefined): Block | null => {
  const at = PHASES.findIndex(([k]) => k === key);
  if (at < 0) return null; // paused etc.: no progress strip rather than a wrong one
  return ['steps', PHASES.map(([, label], i) => [label, i < at ? 'done' : i === at ? 'now' : 'next'])];
};

export const OVERRIDES: Record<string, Override> = {
  status: (t, d) => ({
    ...t,
    pre: '{{project_name}} is now in {{current_status}}.',
    blocks: [
      ['eyebrow', '{{project_name}}'],
      ['h1', 'Now in {{current_status}}'],
      ['p', 'We’ve moved your project to its next stage. The latest milestones and next steps are in your portal.'],
      ['panel', [['Previous', '{{previous_status}}'], ['Now', { badge: '{{current_status}}', tone: 'ok' }], ['Next milestone', '{{next_milestone}}']]],
      ...[phaseSteps(d.phase_key)].filter((b): b is Block => !!b),
      ['cta', 'View project', 'project_url'],
    ],
  }),
  milestone: (t) => ({
    ...t,
    subject: 'Milestone complete: {{milestone_name}}',
    pre: '{{milestone_name}} is complete.',
    req: [...t.req, 'milestone_name', 'project_url'],
    blocks: [
      ['badgeRow', 'Completed', 'ok'],
      ['h1', '{{milestone_name}} is complete'],
      ['panel', [['Project', '{{project_name}}'], ['Completed', '{{event_date}}'], ['Next', '{{next_milestone}}']]],
      ['cta', 'View project', 'project_url'],
    ],
  }),
  action: (t) => ({
    ...t,
    subject: 'Your input is needed: {{item_name}}',
    pre: 'We need something from you to keep {{item_name}} moving.',
    req: [...t.req, 'item_name', 'action_label'],
    opt: [...t.opt, 'action_note'],
    blocks: [
      ['badgeRow', 'Waiting on you', 'warn'],
      ['h1', 'We need your input on {{item_name}}'],
      ['panel', [['Project', '{{project_name}}'], ['Item', '{{item_name}}'], ['Status', '{{action_label}}'], ['Note', '{{action_note}}'], ['By', '{{due_date}}']]],
      ['cta', 'Review and respond', 'project_url'],
      ['small', 'Questions about what’s needed? Reply to this email.'],
    ],
  }),
  handover: (t) => ({
    ...t,
    opt: [...t.opt, 'live_url'],
    blocks: [
      ['badgeRow', 'Ready', 'ok'],
      ['h1', 'Your handover is ready'],
      ['p', 'Your live address, guides and the remaining checklist are in your handover area.'],
      ['panel', [['Project', '{{project_name}}'], ['Live site', '{{live_url}}'], ['Support plan', '{{plan_name}}'], ['Contact', '{{team_email}}']]],
      ['notice', 'Passwords are shared through a secure password manager link, never by email.'],
      ['cta', 'Open handover', 'handover_url'],
    ],
  }),
  // Meetings have no join link stored; the button opens the portal's Meetings page instead of an empty "Join meeting".
  'meeting-reminder': (t) => ({ ...t, blocks: t.blocks.map((b) => (b[0] === 'cta' ? ['cta', 'View meeting', 'dashboard_url'] : b)) }),
  // Our invitations don't expire; they're accepted by signing in with the invited address.
  invite: (t) => ({
    ...t,
    blocks: t.blocks.map((b) => (b[0] === 'small' ? ['small', 'Sign in or create an account with this email address to accept.'] : b)),
  }),
};

export function applyOverride<T extends OverridableTemplate>(id: string, t: T, data: Record<string, string> = {}): T {
  const o = OVERRIDES[id];
  return o ? ({ ...t, ...o(t, data) } as T) : t;
}
