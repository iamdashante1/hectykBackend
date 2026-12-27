import { createHash } from 'node:crypto';
import { HttpError } from '../lib/errors.js';
import { env } from '../config/env.js';
import { calendarDay, day } from '../lib/dates.js';
import { isLocalClient, portalLink } from '../lib/links.js';
import { formatRef, nextSeq } from '../models/Counter.js';
import type { ApprovalDoc } from '../models/Approval.js';
import { Approval } from '../models/Approval.js';
import { EmailLog } from '../models/EmailLog.js';
import { Handover } from '../models/Handover.js';
import { Quote, type QuoteDoc } from '../models/Quote.js';
import type { ProjectEmail, Sender } from '../schemas/projectEmails.js';
import { logger } from '../lib/logger.js';
import { askForApproval, isReview, stillWaiting } from './approvals.js';
import { contactEmail, contactFirstName } from './clients.js';
import { notify, sentOrThrow } from './notify.js';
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
  const base = { project_name: p.name, project_url: p.id ? portalLink(`/projects/${p.id}`, p.clerkUserId) : '' };
  switch (b.template) {
    case 'kickoff': {
      const quote = p.quoteId ? await Quote.findById(p.quoteId).select('number').lean() : null;
      return {
        data: { ...base, start_date: calendarDay(b.startDate), proposal_ref: quote?.number ?? '', next_milestone: p.milestones.find((m) => !m.done)?.title ?? '', ...Object.fromEntries(b.needs.map((n, i) => [`need_${i + 1}`, n])) },
        note: `${p.name}: we start on ${calendarDay(b.startDate)}`,
      };
    }
    case 'design-review':
      return { data: { ...base, deliverable_name: b.deliverable, review_url: b.previewUrl, review_deadline: b.reviewBy ? calendarDay(b.reviewBy) : '' }, note: `Ready for review: ${b.deliverable}` };
    case 'design-approved':
      return { data: { ...base, deliverable_name: b.deliverable, approved_by: b.approvedBy, approval_date: b.approvedOn ? calendarDay(b.approvedOn) : day(new Date()), next_phase: b.nextPhase ?? '' }, note: `Approved: ${b.deliverable}` };
    case 'revision': {
      const ref = formatRef('REV', await nextSeq('revision'));
      return { data: { ...base, deliverable_name: b.deliverable, revision_ref: ref, revision_summary: b.summary }, note: `We’ve got your changes (${ref})` };
    }
    case 'timeline':
      return { data: { ...base, date_name: b.dateName, previous_date: calendarDay(b.previousDate), updated_date: calendarDay(b.updatedDate), change_reason: b.reason ?? '' }, note: `${p.name}: ${b.dateName} moves to ${calendarDay(b.updatedDate)}` };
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
  const words = createHash('sha256').update(JSON.stringify(own && p.id ? b : [b, to.toLowerCase(), p.name])).digest('hex').slice(0, 16);
  let key = `${p.id ? projectMailKey(p.id) : 'direct-mail-'}${b.template}-${words}${b.template === 'project-id' ? `-${Math.floor(Date.now() / 3_600_000)}` : ''}`;
  if (await EmailLog.exists({ dedupeKey: key, status: 'accepted' })) throw new HttpError(409, 'already_sent', b.template === 'project-id' ? 'You sent this within the last hour. Ask them to check their spam folder' : 'This email was already sent');
  if (p.id && isReview(b) && await stillWaiting(p.id, words)) throw new HttpError(409, 'already_sent', 'You already sent this, and it’s waiting for their answer');
  const { data, note } = await compose(p, b, direct);
  // A review asks the client a question. Each round is its own record and its own email, even in the same words.
  const asked = isReview(b) ? await askForApproval(p, b, { to, own, words }) : null;
  if (asked) { key = `${key}-${asked.approval.id}`; data.answer_url = asked.url; }
  const result = sentOrThrow(await notify({ to, recipientId: own ? p.clerkUserId : undefined, template: b.template, data, dedupeKey: key, sender }));
  // They turned these emails off. With an account they still see it in the portal; without one nobody has the link.
  if (asked) await (result.status === 'opted_out' && asked.page ? asked.approval.deleteOne() : Approval.updateOne({ _id: asked.approval._id }, { $set: { emailedAt: new Date() } }));
  if (note && own && p.id) {
    const bell = { title: note.slice(0, 200), url: `/portal/projects/${p.id}` };
    await pushNotification(p.clerkUserId, bell, 'updates');
    await pushToTeam(p.clerkUserId, bell, 'updates', { projectId: p.id });
    await emailTeam({ ownerId: p.clerkUserId, template: b.template, data, dedupeKey: key, projectId: p.id, alreadySent: [to], sender });
  }
  return result;
}

/**
 * The client answered a review: their copy ("Approved" or "We've got your changes"), and their team's. Never throws, so the answer stands.
 * `pageUrl`: the private page of a client without an account, for the button that otherwise opens the portal.
 */
export async function sendAnswerEmail(p: ProjectLike, a: ApprovalDoc, pageUrl?: string) {
  try {
    const deliverable = a.title.replace(/^The /, 'the '), name = a.answer?.name ?? '';
    const b: ProjectEmail = a.status === 'approved' ? { template: 'design-approved', deliverable, approvedBy: name } : { template: 'revision', deliverable, summary: a.answer?.note ?? '' };
    const { data, note } = await compose(p, b);
    if (pageUrl) data.project_url = pageUrl;
    const key = `${projectMailKey(p.id)}${b.template}-${a.id}`, known = pageUrl ? a.sentTo : (await contactEmail(p.clerkUserId)) ?? a.sentTo;
    await notify({ to: known, recipientId: p.clerkUserId, template: b.template, data, dedupeKey: key });
    if (pageUrl || !note) return;
    const bell = { title: note.slice(0, 200), url: `/portal/projects/${p.id}` };
    await pushNotification(p.clerkUserId, bell, 'updates');
    await pushToTeam(p.clerkUserId, bell, 'updates', { projectId: p.id });
    await emailTeam({ ownerId: p.clerkUserId, template: b.template, data, dedupeKey: key, projectId: p.id, alreadySent: [known] });
  } catch (e) { logger.error({ source: 'approval-email', message: e instanceof Error ? e.message : String(e) }); }
}

/** The client accepted: online, or staff recorded a yes given on a call. Once per proposal; never throws. */
export async function proposalAccepted(q: QuoteDoc) {
  if (!q.contact?.email) return;
  await notify({
    to: q.contact.email, recipientId: q.clerkUserId ?? undefined, template: 'proposal-accepted', dedupeKey: `proposal-accepted-${q.id}`,
    data: { proposal_ref: q.acceptedVersion ? `${q.number} v${q.acceptedVersion}` : q.number, project_name: proposalTitle(q) },
  });
}
