import { createHash } from 'node:crypto';
import { HttpError } from '../lib/errors.js';
import { env } from '../config/env.js';
import { isLocalClient, portalLink } from '../lib/links.js';
import { formatRef, nextSeq } from '../models/Counter.js';
import { EmailLog } from '../models/EmailLog.js';
import { Handover } from '../models/Handover.js';
import { Quote, type QuoteDoc } from '../models/Quote.js';
import type { ProjectEmail, Sender } from '../schemas/projectEmails.js';
import { contactEmail, contactFirstName } from './clients.js';
import { day, notify, sentOrThrow } from './notify.js';
import { ensureCodes } from './projectClaims.js';
import { proposalTitle } from './proposals.js';
import { pushNotification } from './push.js';
import { emailTeam, pushToTeam } from './teamNotify.js';

/** The project emails staff send by hand, for things the system can't see happen: a preview is up, a date moved, a thank you. */

interface ProjectLike { id: string; name: string; clerkUserId: string; status: string; code?: string | null; quoteId?: unknown; milestones: { title: string; done: boolean }[] }

export const projectMailKey = (projectId: string) => `project-mail-${projectId}-`;

/** Staff chose the address, and may have filled in what we don't have saved. `p.id` is '' when it isn't about a project in the app. */
export interface Direct { to: string; name?: string; liveUrl?: string }

async function liveUrl(projectId: string) { return (await Handover.findOne({ projectId }).select('liveUrl').lean())?.liveUrl ?? ''; }

/** The template's data, and the notice for the portal's bell (none for the thank you: it is a letter). */
async function compose(p: ProjectLike, b: ProjectEmail, direct?: Direct): Promise<{ data: Record<string, string>; note?: string }> {
  const base = { project_name: p.name, project_url: p.id ? portalLink(`/projects/${p.id}`) : '' };
  switch (b.template) {
    case 'kickoff': {
      const quote = p.quoteId ? await Quote.findById(p.quoteId).select('number').lean() : null;
      return {
        data: { ...base, start_date: day(b.startDate), proposal_ref: quote?.number ?? '', next_milestone: p.milestones.find((m) => !m.done)?.title ?? '', ...Object.fromEntries(b.needs.map((n, i) => [`need_${i + 1}`, n])) },
        note: `${p.name}: we start on ${day(b.startDate)}`,
      };
    }
    case 'design-review':
      return { data: { ...base, deliverable_name: b.deliverable, review_url: b.previewUrl, review_deadline: b.reviewBy ? day(b.reviewBy) : '' }, note: `Ready for review: ${b.deliverable}` };
    case 'design-approved':
      return { data: { ...base, deliverable_name: b.deliverable, approved_by: b.approvedBy, approval_date: day(b.approvedOn ?? new Date()), next_phase: b.nextPhase ?? '' }, note: `Approved: ${b.deliverable}` };
    case 'revision': {
      const ref = formatRef('REV', await nextSeq('revision'));
      return { data: { ...base, deliverable_name: b.deliverable, revision_ref: ref, revision_summary: b.summary }, note: `We’ve got your changes (${ref})` };
    }
    case 'timeline':
      return { data: { ...base, date_name: b.dateName, previous_date: day(b.previousDate), updated_date: day(b.updatedDate), change_reason: b.reason ?? '' }, note: `${p.name}: ${b.dateName} moves to ${day(b.updatedDate)}` };
    case 'final-review':
      return { data: { ...base, staging_url: b.stagingUrl }, note: `${p.name} is ready for your final review` };
    case 'maintenance': {
      const at = (d: Date, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en', { ...o, timeZone: b.timezone }).format(d);
      const sameDay = at(b.startsAt, { dateStyle: 'long' }) === at(b.endsAt, { dateStyle: 'long' });
      const when = `${at(b.startsAt, { dateStyle: 'long', timeStyle: 'short' })} to ${at(b.endsAt, sameDay ? { timeStyle: 'short' } : { dateStyle: 'long', timeStyle: 'short' })} (${b.timezone})`;
      return { data: { maintenance_window: when, maintenance_impact: b.impact, live_url: direct?.liveUrl ?? await liveUrl(p.id) }, note: `Planned maintenance: ${when}` };
    }
    case 'project-id': {
      if (!env.PORTAL_ENABLED) throw new HttpError(409, 'portal_offline', 'The client portal is offline, so there is nowhere to use a project ID yet');
      if (!isLocalClient(p.clerkUserId)) throw new HttpError(409, 'has_account', 'This client already has an account');
      const code = (await ensureCodes([p]))[0]?.code;
      if (!code) throw new HttpError(409, 'still_pitch', 'Pitches are private. Start the project first, then send its ID');
      return { data: { project_name: p.name, project_code: code, signup_url: `${env.APP_URL}/sign-up` } }; // no bell notice: they have no account
    }
    case 'thank-you': {
      const [name, url] = await Promise.all([direct?.name ?? (p.clerkUserId ? contactFirstName(p.clerkUserId) : null), direct?.liveUrl ?? liveUrl(p.id)]);
      if (!url) throw new HttpError(409, 'no_live_url', direct ? 'Add their website’s address. The letter links to it' : 'Save the live address on this project’s handover first');
      if (!name) throw new HttpError(422, 'no_client_name', 'This client has no name saved, and the email greets them by name');
      return { data: { project_name: p.name, client_name: name, live_url: url } };
    }
  }
}

/**
 * Sends one, to the client or to the address in `direct`. Only the client's own address gets the portal notice, their team's copies and
 * their email choices: anywhere else, it is just that one email.
 * The same words never go twice; a thank you goes once per project. A project ID can be asked for again, an hour later.
 */
export async function sendProjectEmail(p: ProjectLike, b: ProjectEmail, direct?: Direct, sender?: Sender) {
  const known = p.clerkUserId ? await contactEmail(p.clerkUserId) : null, to = direct?.to ?? known;
  if (!to) throw new HttpError(422, 'no_client_email', 'This client has no email address');
  const own = !!known && to.toLowerCase() === known.toLowerCase();
  const key = `${p.id ? projectMailKey(p.id) : 'direct-mail-'}${b.template}-${createHash('sha256').update(JSON.stringify(own && p.id ? b : [b, to.toLowerCase(), p.name])).digest('hex').slice(0, 16)}${b.template === 'project-id' ? `-${Math.floor(Date.now() / 3_600_000)}` : ''}`;
  if (await EmailLog.exists({ dedupeKey: key, status: 'accepted' })) throw new HttpError(409, 'already_sent', b.template === 'project-id' ? 'You sent this within the last hour. Ask them to check their spam folder' : 'This email was already sent');
  const { data, note } = await compose(p, b, direct);
  const result = sentOrThrow(await notify({ to, recipientId: own ? p.clerkUserId : undefined, template: b.template, data, dedupeKey: key, sender }));
  if (note && own && p.id) {
    const bell = { title: note.slice(0, 200), url: `/portal/projects/${p.id}` };
    await pushNotification(p.clerkUserId, bell, 'updates');
    await pushToTeam(p.clerkUserId, bell, 'updates', { projectId: p.id });
    await emailTeam({ ownerId: p.clerkUserId, template: b.template, data, dedupeKey: key, projectId: p.id, alreadySent: [to], sender });
  }
  return result;
}

/** The client accepted: online, or staff recorded a yes given on a call. Once per proposal; never throws. */
export async function proposalAccepted(q: QuoteDoc) {
  if (!q.contact?.email) return;
  await notify({
    to: q.contact.email, recipientId: q.clerkUserId ?? undefined, template: 'proposal-accepted', dedupeKey: `proposal-accepted-${q.id}`,
    data: { proposal_ref: q.acceptedVersion ? `${q.number} v${q.acceptedVersion}` : q.number, project_name: proposalTitle(q) },
  });
}
