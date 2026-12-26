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
  ['onboarding', 'Planning'], // the stored name; people did their onboarding when they signed up, so they never read it here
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

/** `point_1`, `point_2`… as a block's items: a list whose length only the data knows, still escaped like any other value. */
const listOf = (d: Record<string, string>, key: string) => Object.keys(d).filter((k) => new RegExp(`^${key}_\\d+$`).test(k) && d[k]?.trim())
  .sort((a, b) => Number(a.split('_').pop()) - Number(b.split('_').pop())).map((k) => `{{${k}}}`);

/** Clerk signs people in with a code, not a link: the same email carries the code when there is one. */
const withCode = (why: string): Override => (t, d) => (d.code ? {
  ...t,
  subject: '{{code}} is your Hectyk code',
  pre: why,
  req: ['code'],
  opt: [],
  blocks: [
    ['eyebrow', why],
    ['h1', '{{code}}'],
    ['p', 'Type this code on the page where you asked for it. It works once and expires soon.'],
    ['notice', 'If you didn’t ask for this, you can ignore this email. Never give this code to anyone: Hectyk will never ask you for it.'],
  ],
} : t);

/** Join (when there is a video link) and Add to calendar. Without a video link the button opens the portal's Meetings page. */
const meetingLinks = (d: Record<string, string>): Block[] => [
  d.meeting_url ? ['cta', 'Join meeting', 'meeting_url'] : ['cta', 'View meeting', 'dashboard_url'],
  ...(d.calendar_url ? [['link', 'Add to calendar', 'calendar_url']] : []),
];

export const OVERRIDES: Record<string, Override> = {
  verify: withCode('Confirm it’s you'),
  reset: withCode('Reset your password'),
  // As many changes as there are (change_1, change_2…).
  'legal-update': (t, d) => ({ ...t, blocks: t.blocks.map((b) => (b[0] === 'bullets' ? ['bullets', listOf(d, 'change')] : b)) }),
  // Sent once, however the project started: a request accepted, a pitch that became real, or added by us.
  'project-created': (t) => ({
    ...t,
    subject: '{{project_name}} has started',
    pre: 'Follow it in your dashboard.',
    opt: [],
    blocks: [
      ['eyebrow', '{{project_name}}'],
      ['h1', 'Your project has started'],
      ['p', 'We’re on it. You can follow each stage, review designs and share files in your dashboard.'],
      phaseSteps('onboarding')!,
      ['cta', 'View your project', 'project_url'],
    ],
  }),
  // Clerk doesn't always know a first name, and "Hi ," reads badly.
  'pw-changed': (t) => ({ ...t, opt: [], blocks: t.blocks.map((b) => (b[0] === 'p' ? ['p', 'The password for your Hectyk account was changed.'] : b[0] === 'panel' ? ['panel', [['When', '{{event_date}}']]] : b)) }),
  // Below: designs whose lists, reasons and names were sample copy. Staff type the real ones when they send.
  kickoff: (t, d) => ({
    ...t,
    pre: 'We start on {{start_date}}.',
    req: ['project_name', 'start_date', 'project_url'],
    opt: ['proposal_ref', 'next_milestone'],
    blocks: [
      ['eyebrow', 'Kickoff'],
      ['h1', 'We start on {{start_date}}'],
      ['panel', [['Project', '{{project_name}}'], ['Proposal', '{{proposal_ref}}'], ['Next milestone', '{{next_milestone}}']]],
      ...(listOf(d, 'need').length ? [['p', 'To get going, we’ll need:'], ['bullets', listOf(d, 'need')]] : []),
      ['cta', 'View project', 'project_url'],
    ],
  }),
  // With answer_url the client approves or asks for changes online. Without it (sent to someone who can't answer) they reply.
  'design-review': (t, d) => ({
    ...t,
    pre: '{{deliverable_name}} is ready. Tell us what you think.',
    req: ['project_name', 'deliverable_name', 'review_url'],
    opt: ['review_deadline', 'answer_url'],
    blocks: [
      ['eyebrow', '{{project_name}}'],
      ['h1', '{{deliverable_name}} is ready for review'],
      ['p', 'This is a preview, not the live website. Look at the layout, the order of the content and the pictures.'],
      ['panel', [['For review', '{{deliverable_name}}'], ['Status', { badge: 'Awaiting review', tone: 'warn' }], ['Review by', '{{review_deadline}}']]],
      ...(d.answer_url
        ? [['p', 'Happy with it, or want changes? Tell us online. It takes a minute.'], ['cta', 'Review and answer', 'answer_url'], ['link', 'Open the preview', 'review_url']]
        : [['p', 'Happy with it, or want changes? Reply to this email and tell us.'], ['cta', 'See the preview', 'review_url']]),
    ],
  }),
  'final-review': (t, d) => (d.answer_url ? {
    ...t,
    pre: 'Your website is finished. One last look before it goes live.',
    opt: [...t.opt, 'answer_url'],
    blocks: [
      ['badgeRow', 'Preview · not public', 'warn'],
      ['h1', 'Your website is ready for final review'],
      ['panel', [['Project', '{{project_name}}'], ['Preview', '{{staging_url}}']]],
      ['p', 'Before we launch:'],
      ['steps', [['Check every page on your phone and computer', 'now'], ['Check your contact details and prices', 'next'], ['Approve it, or ask for changes', 'next']]],
      ['cta', 'Review and answer', 'answer_url'],
      ['link', 'Open the preview', 'staging_url'],
    ],
  } : t),
  'design-approved': (t) => ({
    ...t,
    pre: 'Your approval is recorded.',
    req: ['project_name', 'deliverable_name', 'approved_by', 'approval_date', 'project_url'],
    opt: ['next_phase'],
    blocks: [
      ['badgeRow', 'Approved', 'ok'],
      ['h1', 'Thanks for approving {{deliverable_name}}'],
      ['panel', [['Project', '{{project_name}}'], ['Approved by', '{{approved_by}}'], ['Date', '{{approval_date}}'], ['Next', '{{next_phase}}']]],
      ['p', 'Didn’t approve this, or changed your mind? Reply straight away.'],
      ['cta', 'View project', 'project_url'],
    ],
  }),
  revision: (t) => ({
    ...t,
    req: ['project_name', 'revision_ref', 'deliverable_name', 'revision_summary', 'project_url'],
    blocks: [
      ['eyebrow', '{{project_name}}'],
      ['h1', 'We’ve got your changes'],
      ['panel', [['Reference', '{{revision_ref}}'], ['For', '{{deliverable_name}}'], ['Changes', '{{revision_summary}}']]],
      ['p', 'We’ll let you know when the next version is ready. If we’ve missed something, reply to this email.'],
      ['cta', 'View project', 'project_url'],
    ],
  }),
  timeline: (t) => ({
    ...t,
    pre: '{{date_name}} moves to {{updated_date}}.',
    req: ['project_name', 'date_name', 'previous_date', 'updated_date', 'project_url'],
    opt: ['change_reason'],
    blocks: [
      ['eyebrow', '{{project_name}}'],
      ['h1', '{{date_name}} moves to {{updated_date}}'],
      ['panel', [['Was', '{{previous_date}}'], ['Now', '{{updated_date}}'], ['Reason', '{{change_reason}}']]],
      ['cta', 'View project', 'project_url'],
    ],
  }),
  'meeting-confirm': (t, d) => ({
    ...t,
    opt: ['meeting_url', 'calendar_url', 'meeting_format'],
    blocks: [...t.blocks.filter((b) => b[0] !== 'cta' && b[0] !== 'small'), ...meetingLinks(d), ['small', 'Need a different time? Reply to this email.']],
  }),
  'meeting-moved': (t, d) => ({
    ...t,
    opt: ['meeting_url', 'calendar_url', 'meeting_format'],
    blocks: [
      ['eyebrow', 'New time'],
      ['h1', '{{meeting_title}} has a new time'],
      ['panel', [['Was', '{{previous_meeting}}'], ['Now', '{{meeting_date}}, {{meeting_time}} ({{timezone}})'], ['Where', '{{meeting_format}}']]],
      ...meetingLinks(d),
      ...(d.calendar_url ? [['small', 'Already added the old time to your calendar? Adding it again should update it. If you see both, delete the old one.']] : []),
      ['small', 'Can’t make it? Reply to this email.'],
    ],
  }),
  'meeting-follow': (t, d) => ({
    ...t,
    pre: 'What we agreed.',
    req: ['meeting_title', 'point_1'],
    opt: [],
    blocks: [
      ['eyebrow', 'Follow-up'],
      ['h1', 'Thanks for your time'],
      ['p', 'Here’s what we agreed in {{meeting_title}}:'],
      ['bullets', listOf(d, 'point')],
      ['p', 'Something missing or not right? Reply to this email.'],
    ],
  }),
  'proposal-accepted': (t) => ({
    ...t,
    subject: 'Accepted: {{project_name}}',
    pre: 'Your first invoice and next steps are on the way.',
    blocks: [
      ['badgeRow', 'Accepted', 'ok'],
      ['h1', 'You’re all set'],
      ['p', 'Proposal {{proposal_ref}} for {{project_name}} is accepted. We’ll send the first invoice and next steps shortly.'],
      ['steps', [['Proposal accepted', 'done'], ['First invoice', 'now'], ['Kickoff', 'next']]],
      ['small', 'Questions? Reply to this email.'],
    ],
  }),
  renewal: (t) => ({
    ...t,
    pre: '{{plan_amount}} a month.',
    blocks: [
      ['eyebrow', 'Monthly plan'],
      ['h1', '{{plan_name}} renews {{renewal_date}}'],
      ['panel', [['Plan', '{{plan_name}}'], ['Amount', '{{plan_amount}} a month'], ['Renews', '{{renewal_date}}']]],
      ['p', 'You don’t need to do anything now. We’ll send the invoice when it’s due.'],
      ['small', 'Want to change or stop it? Reply to this email.'],
    ],
  }),
  maintenance: (t) => ({
    ...t,
    req: ['maintenance_window', 'maintenance_impact'],
    opt: ['live_url'],
    blocks: [
      ['badgeRow', 'Planned maintenance', 'neutral'],
      ['h1', 'We’re working on your website'],
      ['panel', [['When', '{{maintenance_window}}'], ['Website', '{{live_url}}'], ['What to expect', '{{maintenance_impact}}']]],
      ['small', 'Is this a bad time for you? Reply to this email and we’ll move it.'],
    ],
  }),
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
  'meeting-reminder': (t, d) => ({
    ...t,
    pre: '{{meeting_time}} {{timezone}}.',
    opt: ['meeting_url', 'calendar_url', 'meeting_format', 'duration'],
    blocks: [...t.blocks.filter((b) => b[0] !== 'cta'), ...meetingLinks(d), ['small', 'Can’t make it? Reply to this email.']],
  }),
  // What the team wrote, one paragraph per line (line_1, line_2…).
  'support-reply': (t, d) => ({
    ...t,
    blocks: [
      ['eyebrow', 'Support · {{ticket_ref}}'],
      ['h1', 'We’ve replied to your request'],
      ['panel', [['Your request', '{{issue_summary}}']]],
      ...listOf(d, 'line').map((l) => ['p', l, true]),
      ['cta', 'Reply in your portal', 'reply_url'],
      ['small', 'Replying there keeps everything about this request in one place.'],
    ],
  }),
  // The designed copy is sample text ("You're now an Owner"). Used for team access changes: removed from a team,
  // invoice access given or taken away.
  permission: (t) => ({
    ...t,
    req: ['organization_name', 'access_title', 'access_note'],
    opt: [],
    pre: '{{access_title}}',
    blocks: [
      ['eyebrow', 'Access change'],
      ['h1', '{{access_title}}'],
      ['p', '{{access_note}}'],
      ['cta', 'Open your portal', 'dashboard_url'],
    ],
  }),
  // The designed lines ("Discovery and strategy… Included") were sample copy. The real lines are on the proposal page and
  // in its PDF; the email states the total and links straight to the proposal (proposal_url, a single-use review link).
  proposal: (t) => ({
    ...t,
    req: ['proposal_ref', 'project_name', 'proposal_total', 'currency', 'proposal_url'],
    opt: ['proposal_expires'],
    blocks: [
      ['eyebrow', 'Proposal {{proposal_ref}}'],
      ['h1', 'Your proposal for {{project_name}} is ready'],
      ['p', 'It lists what’s included and what it costs. Nothing starts until you accept it, which you can do on the same page.'],
      ['panel', [['Total', '{{proposal_total}} {{currency}}'], ['Valid until', '{{proposal_expires}}']]],
      ['cta', 'Review proposal', 'proposal_url'],
      ['small', 'Questions or changes? Reply to this email.'],
      ['fallback', 'proposal_url'],
    ],
  }),
};

export function applyOverride<T extends OverridableTemplate>(id: string, t: T, data: Record<string, string> = {}): T {
  const o = OVERRIDES[id];
  return o ? ({ ...t, ...o(t, data) } as T) : t;
}
