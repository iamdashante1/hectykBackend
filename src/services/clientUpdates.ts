import { PHASES } from '../email/overrides.js';
import { portalLink } from '../lib/links.js';
import { Handover } from '../models/Handover.js';
import { Onboarding, Project } from '../models/Work.js';
import { contactEmail } from './clients.js';
import { day, notify } from './notify.js';
import { pushNotification } from './push.js';
import { emailTeam, pushToTeam } from './teamNotify.js';

/**
 * Tells a client about changes the studio makes to their work: in-app notification plus the matching email (which
 * respects their Settings choices through notify()). Never throws; a failed message never undoes the staff action.
 */

const LABEL: Record<string, string> = { ...Object.fromEntries(PHASES), launched: 'Launched', paused: 'Paused', cancelled: 'Cancelled' };
const phaseLabel = (s: string) => LABEL[s] ?? s;

interface ProjectLike { id: string; name: string; clerkUserId: string; tierId?: string | null; milestones: { title: string; done: boolean }[] }

/** Before the work, and never news to the client: their own request waiting for us, a pitch that isn't theirs yet, one that was declined (handled in person). */
const NOT_STARTED = new Set(['requested', 'pitch', 'declined']);

export async function projectStatusChanged(p: ProjectLike, before: string, after: string) {
  if (before === after || NOT_STARTED.has(after)) return;
  const started = after === 'onboarding' && NOT_STARTED.has(before);
  const note = { title: started ? `${p.name} has started` : `${p.name}: now ${phaseLabel(after).toLowerCase()}`, url: `/portal/projects/${p.id}` };
  await pushNotification(p.clerkUserId, note, 'updates');
  await pushToTeam(p.clerkUserId, note, 'updates', { projectId: p.id });
  const to = await contactEmail(p.clerkUserId);
  const projectUrl = portalLink(`/projects/${p.id}`, p.clerkUserId);
  const nextMilestone = p.milestones.find((m) => !m.done)?.title ?? '';

  if (started) { // the same email and key as a project we add ourselves (controllers/projects.ts), so it goes out once per project
    const mail = { template: 'project-created', dedupeKey: `project-created-${p.id}`, data: { project_name: p.name, project_url: projectUrl } };
    if (to) await notify({ to, recipientId: p.clerkUserId, ...mail });
    await emailTeam({ ownerId: p.clerkUserId, ...mail, projectId: p.id, alreadySent: [to] });
    return;
  }

  if (after === 'launched') {
    // The "launched" email promises a live address and a handover area; send it only when both exist, else a plain status update.
    const [h, onb] = await Promise.all([Handover.findOne({ projectId: p.id }).lean(), Onboarding.findOne({ clerkUserId: p.clerkUserId }).lean()]);
    const org = (onb?.answers as Record<string, string> | undefined)?.org?.trim();
    if (h?.liveUrl && org) {
      const data = { organization_name: org, live_url: h.liveUrl, launch_date: day(h.launchedAt ?? new Date()), handover_url: portalLink('/handover', p.clerkUserId) };
      if (to) await notify({ to, recipientId: p.clerkUserId, template: 'launched', dedupeKey: `launched-${p.id}`, data });
      await emailTeam({ ownerId: p.clerkUserId, template: 'launched', dedupeKey: `launched-${p.id}`, data, projectId: p.id, alreadySent: [to] });
      return;
    }
  }
  const key = `status-${p.id}-${after}-${Date.now()}`;
  const data = { project_name: p.name, current_status: phaseLabel(after), previous_status: NOT_STARTED.has(before) ? '' : phaseLabel(before), project_url: projectUrl, next_milestone: nextMilestone, phase_key: after };
  if (to) await notify({ to, recipientId: p.clerkUserId, template: 'status', dedupeKey: key, data });
  await emailTeam({ ownerId: p.clerkUserId, template: 'status', dedupeKey: key, data, projectId: p.id, alreadySent: [to] });
}

/** One email per milestone the staff just ticked (by title, so reordering the list doesn't re-send). */
export async function milestonesCompleted(p: ProjectLike, before: { title: string; done: boolean }[]) {
  const wasDone = new Set(before.filter((m) => m.done).map((m) => m.title));
  const newlyDone = p.milestones.filter((m) => m.done && !wasDone.has(m.title));
  if (!newlyDone.length) return;
  const to = await contactEmail(p.clerkUserId);
  const next = p.milestones.find((m) => !m.done)?.title ?? '';
  for (const m of newlyDone) {
    const note = { title: `Milestone complete: ${m.title}`, url: `/portal/projects/${p.id}` };
    await pushNotification(p.clerkUserId, note, 'updates');
    await pushToTeam(p.clerkUserId, note, 'updates', { projectId: p.id });
    const key = `milestone-${p.id}-${m.title.toLowerCase()}`;
    const data = { project_name: p.name, milestone_name: m.title, event_date: day(new Date()), next_milestone: next, project_url: portalLink(`/projects/${p.id}`, p.clerkUserId) };
    if (to) await notify({ to, recipientId: p.clerkUserId, template: 'milestone', dedupeKey: key, data });
    await emailTeam({ ownerId: p.clerkUserId, template: 'milestone', dedupeKey: key, data, projectId: p.id, alreadySent: [to] });
  }
}

const NEEDS_CLIENT: Record<string, string> = { awaiting_info: 'Awaiting your info', awaiting_approval: 'Awaiting your approval' };

/** A delivery item now waits on the client: email them (the in-app notification is sent by the route for every change). */
export async function deliveryChanged(d: { id: string; name: string; clerkUserId: string; projectId?: unknown; note?: string | null }, before: string, after: string) {
  if (before === after || !NEEDS_CLIENT[after]) return;
  const to = await contactEmail(d.clerkUserId);
  const key = `action-${d.id}-${after}-${Date.now()}`;
  const project = d.projectId ? await Project.findById(d.projectId).select('name').lean().catch(() => null) : null;
  const data = { project_name: project?.name ?? d.name, item_name: d.name, action_label: NEEDS_CLIENT[after]!, action_note: d.note ?? '', project_url: portalLink(d.projectId ? `/projects/${String(d.projectId)}` : '/projects', d.clerkUserId) };
  if (to) await notify({ to, recipientId: d.clerkUserId, template: 'action', dedupeKey: key, data });
  await emailTeam({ ownerId: d.clerkUserId, template: 'action', dedupeKey: key, data, projectId: d.projectId, strict: true, alreadySent: [to] });
}

/** First time a handover gets a live address, tell the client it's ready. Later edits are silent. */
export async function handoverPublished(project: { id: string; name: string; clerkUserId: string }, liveUrl: string) {
  const note = { title: `Your handover for ${project.name} is ready`, url: '/portal/handover' };
  await pushNotification(project.clerkUserId, note, 'updates');
  await pushToTeam(project.clerkUserId, note, 'updates', { projectId: project.id });
  const to = await contactEmail(project.clerkUserId);
  const data = { project_name: project.name, handover_url: portalLink('/handover', project.clerkUserId), live_url: liveUrl };
  if (to) await notify({ to, recipientId: project.clerkUserId, template: 'handover', dedupeKey: `handover-${project.id}`, data });
  await emailTeam({ ownerId: project.clerkUserId, template: 'handover', dedupeKey: `handover-${project.id}`, data, projectId: project.id, alreadySent: [to] });
}
