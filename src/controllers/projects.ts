import type { RequestHandler } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { HttpError, notFound } from '../lib/errors.js';
import { chooseNewsletter, newsletterChoice } from '../services/newsletter.js';
import { canSeeProject, idParam, isStaff, limitedProjects, ownerOf, scopeUserId } from '../lib/access.js';
import { Handover } from '../models/Handover.js';
import { Membership } from '../models/Team.js';
import { pushToTeam, emailTeam } from '../services/teamNotify.js';
import { teamEvent } from '../services/teamEvents.js';
import { CLIENT_SEES, DELIVERY_STATUSES, isPrivate, PROJECT_STATUSES, DeliveryItem, Onboarding, Preference, Project } from '../models/Work.js';
import { notify } from '../services/notify.js';
import { audit } from '../lib/audit.js';
import { portalLink } from '../lib/links.js';
import { notifyStaff, pushNotification } from '../services/push.js';
import { describeUsers, getUserEmail, setOnboarded } from '../services/identity.js';
import { logger } from '../lib/logger.js';
import { SERVICE_DEFAULT, detailsSaveSchema, onboardingSaveSchema, submitProblems } from '../schemas/onboarding.js';
import { deliveryChanged, milestonesCompleted, projectStatusChanged } from '../services/clientUpdates.js';
import { milestones, preferencesSchema, projectCreateSchema, projectRequestSchema } from '../schemas/projects.js';
import { tasksFollow } from '../services/milestoneTasks.js';
import { claimProject, ensureCodes, tellStaffJoined } from '../services/projectClaims.js';
import { mustBeOpen, mustBeRunning, removedIds } from '../services/projectRemoval.js';
import { recordEngagement } from '../services/offers.js';
import { ownerOnly } from './team.js';
import { ALLOWED, WORKING } from './projectAsks.js';

/** Handlers for routes/projects.ts (wiring, paths and middleware live there). */
/** A pitch or declined pitch isn't the client's project yet: no client messages. */
export const SILENT_STATUSES = new Set(['pitch', 'declined', 'cancelled']);

export const getProjects: RequestHandler = async (req, res, next) => {
  try {
    const all = isStaff(req) && typeof req.query.clientId !== 'string'; // staff see every client's projects
    // A pitch is the team's draft, not the client's project yet: clients never see one, or one they turned down.
    // A member the owner limited to some projects sees only those.
    const only = limitedProjects(req);
    // Removed projects have their own list (GET /removed). One the client took off their list is marked, so they can put it back.
    const rows = await Project.find({ removedAt: null, ...(all ? (typeof req.query.status === 'string' ? { status: req.query.status } : {}) : { clerkUserId: scopeUserId(req), ...(isStaff(req) ? {} : CLIENT_SEES), ...(only ? { _id: { $in: only } } : {}) }) } as Record<string, unknown>).sort({ createdAt: -1 }).limit(200).select(isStaff(req) ? '' : '-code');
    res.json({ data: isStaff(req) ? await ensureCodes(rows) : rows });
  } catch (e) { next(e); }
};

export const getById: RequestHandler = async (req, res, next) => {
  try {
    const p = await Project.findById(idParam(req));
    if (!p || p.purgeStartedAt || (!isStaff(req) && (p.removedAt || p.clerkUserId !== ownerOf(req) || isPrivate(p) || !canSeeProject(req, p.id)))) throw notFound('Project');
    if (isStaff(req)) await ensureCodes([p]); else p.code = undefined; // the ID is for staff to pass on
    res.json({ data: p });
  } catch (e) { next(e); }
};

/**
 * A client asks for a new project (New project in the portal). It's created as `requested` with their brief, so it shows in
 * their projects straight away; the team is alerted and accepts it (→ onboarding) or declines it. Team members create it
 * for their account owner, like everything else they do.
 */
const MAX_OPEN_REQUESTS = 10;
export const postProjectRequest: RequestHandler = async (req, res, next) => {
  try {
    const b = projectRequestSchema.parse(req.body);
    const owner = ownerOf(req);
    // A cap on briefs still waiting for the team, so a stuck form or a script can't flood the queue.
    if (await Project.countDocuments({ clerkUserId: owner, status: 'requested' }) >= MAX_OPEN_REQUESTS) {
      throw new HttpError(429, 'too_many_requests', `You have ${MAX_OPEN_REQUESTS} briefs waiting for the team. They'll reply soon; email them if it's urgent.`);
    }
    const { name, ...brief } = b;
    const p = await Project.create({ clerkUserId: owner, name, status: 'requested', brief: { ...brief, deadline: brief.deadline || undefined } });
    await recordEngagement({ account: owner }, 'brief');
    await audit(req, 'project.request', p.id, `Client asked for "${p.name}" (${b.type})`);
    // A member limited to some projects can always see the ones they asked for.
    if (limitedProjects(req)) await Membership.updateOne({ memberId: req.principal!.clerkUserId, ownerId: owner }, { $addToSet: { projectIds: p.id } });
    await teamEvent(req, owner, { kind: 'project_request', summary: `Asked for a new project: ${p.name}`, projectId: p.id, url: `/portal/projects/${p.id}` });
    await notifyStaff({ title: `New project request: ${p.name}`, body: `${b.type}. ${b.goal.slice(0, 140)}`, url: `/(app)/project/${p.id}` }); // a screen in the team's mobile app, like every staff alert
    res.status(201).json({ data: p });
  } catch (e) { next(e); }
};

/** Signed up after we started working together: the project ID we gave them brings their projects, invoices and files over. */
export const postProjectClaim: RequestHandler = async (req, res, next) => {
  try {
    ownerOnly(req);
    const { code } = z.object({ code: z.string().trim().min(1, 'Enter your project ID').max(40) }).parse(req.body);
    const me = ownerOf(req);
    const r = await claimProject(code, me);
    if (r.client) {
      await audit(req, 'client.link', me, `${r.client.name} joined with a project ID (${r.records} records moved)`);
      const email = await getUserEmail(me), known = r.client.email;
      await tellStaffJoined(r.client.name, me, `They used the project ID for ${r.project.name}.${email && known && email.toLowerCase() !== known.toLowerCase() ? ` They signed up as ${email}, not ${known}, so check it’s them.` : ''}`);
    }
    res.json({ data: { projectId: String(r.project._id), name: r.project.name } });
  } catch (e) { next(e); }
};

export const postProjects: RequestHandler = async (req, res, next) => {
  try {
    const b = projectCreateSchema.parse(req.body);
    const p = await Project.create({ clerkUserId: b.clerkUserId, name: b.name, tierId: b.tierId, upkeep: b.upkeep, milestones: b.milestones, status: b.status, ...(b.website ? { addedFinished: true } : {}) });
    if (b.website) {
      // Already live: recorded quietly, with no email or alert to the client.
      try { await Handover.create({ clerkUserId: b.clerkUserId, projectId: p.id, liveUrl: b.website.url, launchedAt: b.website.launchedAt }); }
      catch (e) { await Project.deleteOne({ _id: p._id }); throw e; } // never half a website
      await audit(req, 'project.create', p.id, `Finished website "${p.name}" added`);
      return void res.status(201).json({ data: p });
    }
    const pitch = b.status === 'pitch';
    if (b.status === 'onboarding') await recordEngagement({ account: b.clerkUserId }, 'project', p.createdAt); // from its own start, or it would look like earlier work
    if (!pitch) {
      const note = { title: `${p.name} has started`, url: `/portal/projects/${p.id}` };
      await pushNotification(b.clerkUserId, note, 'updates');
      await pushToTeam(b.clerkUserId, note, 'updates', { projectId: p.id });
    }
    await audit(req, 'project.create', p.id, pitch ? `Pitch "${p.name}" created` : `Project "${p.name}" created`);
    if (!pitch) {
      const data = { project_name: p.name, project_url: portalLink(`/projects/${p.id}`, p.clerkUserId) };
      if (b.clientEmail) await notify({ to: b.clientEmail, recipientId: b.clerkUserId, template: 'project-created', data, dedupeKey: `project-created-${p.id}` });
      await emailTeam({ ownerId: b.clerkUserId, template: 'project-created', data, dedupeKey: `project-created-${p.id}`, projectId: p.id, alreadySent: [b.clientEmail] });
    }
    res.status(201).json({ data: p });
  } catch (e) { next(e); }
};

/**
 * Where a project can go from each status, so a tap in the app can't make one the client is following disappear, or undo a
 * launch into a request. Cancelled has its own rule below. The app offers the same moves (mobile project/[id].tsx `movesFrom`).
 */
const movesFrom = (p: { status: string; brief?: unknown }): readonly string[] => {
  switch (p.status) {
    case 'requested': return ['onboarding', 'declined'];
    case 'pitch': return ['onboarding', 'declined'];
    case 'declined': return ['onboarding', p.brief ? 'requested' : 'pitch'];
    case 'launched': return [...WORKING, 'paused'];
    default: return [...WORKING, 'paused', 'launched'];
  }
};

export const patchById: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ status: z.enum(PROJECT_STATUSES).exclude(['cancelled']).optional(), milestones: milestones.optional() }).parse(req.body);
    const p = mustBeOpen(await Project.findById(idParam(req)));
    const before = p.status;
    // Cancelled: it can only be opened again, at a stage of work (or as the request it was).
    if (before === 'cancelled') {
      if (!b.status) mustBeRunning(p);
      else if (![...WORKING, 'paused', ...(p.cancelledFrom === 'requested' ? ['requested'] : [])].includes(b.status)) throw new HttpError(409, 'cancelled', 'A cancelled project can only be reopened at a stage of work.');
    }
    else if (b.status && b.status !== before && !movesFrom(p).includes(b.status)) throw new HttpError(409, 'invalid_state', 'This project can’t go to that status from where it is now. Refresh to see where it can go.');
    const beforeMilestones = p.milestones.map((m) => ({ title: m.title, done: m.done }));
    if (b.status) p.status = b.status;
    if (b.status === 'launched' && before !== 'launched' && !p.addedFinished && !p.reviewAsk) p.set('reviewAsk', { since: new Date() });
    if (b.status && b.status !== before) {
      p.pausedFrom = b.status === 'paused' && WORKING.includes(before) ? before : undefined;
      if (before === 'cancelled') p.set({ cancelledFrom: undefined, cancelledAt: undefined, cancelReason: undefined, clientHiddenAt: undefined, restoredAt: undefined }); // opened again
      if (p.ask && !ALLOWED[p.ask.kind].includes(b.status)) p.set('ask', undefined); // e.g. asked to pause, and now it is
    }
    p.$where = { removedAt: null, status: before }; // it may have been cancelled or removed a moment ago
    if (b.milestones) p.set('milestones', b.milestones);
    await p.save().catch((e: unknown) => { throw e instanceof mongoose.Error.DocumentNotFoundError ? new HttpError(409, 'changed', 'This project just changed. Open it again first.') : e; });
    if (b.milestones) await tasksFollow(p.id, beforeMilestones.map((m) => m.title), b.milestones.map((m) => m.title));
    if (b.status) await projectStatusChanged(p, before, b.status);
    if (b.milestones && !SILENT_STATUSES.has(p.status)) await milestonesCompleted(p, beforeMilestones);
    await audit(req, 'project.update', p.id, b.status && b.status !== before ? `${p.name} moved to ${b.status}${b.milestones ? ', and its milestones updated' : ''}` : `${p.name} milestones updated`);
    res.json({ data: p });
  } catch (e) { next(e); }
};

export const getDelivery: RequestHandler = async (req, res, next) => {
  try {
    const all = isStaff(req) && typeof req.query.clientId !== 'string';
    const only = limitedProjects(req), gone = await removedIds(all ? undefined : scopeUserId(req));
    res.json({ data: await DeliveryItem.find({ ...(all ? (typeof req.query.status === 'string' ? { status: req.query.status } : {}) : { clerkUserId: scopeUserId(req) }), projectId: { $nin: gone, ...(only ? { $in: only } : {}) } } as Record<string, unknown>).sort({ createdAt: -1 }).limit(300) });
  } catch (e) { next(e); }
};

export const getDeliveryById: RequestHandler = async (req, res, next) => {
  try {
    const d = await DeliveryItem.findOne({ _id: idParam(req), ...(isStaff(req) ? {} : { clerkUserId: ownerOf(req) }) });
    if (!d || !canSeeProject(req, d.projectId)) throw notFound('Delivery item');
    res.json({ data: d });
  } catch (e) { next(e); }
};

export const patchDeliveryById: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ status: z.enum(DELIVERY_STATUSES), note: z.string().trim().max(1000).optional() }).parse(req.body);
    const d = await DeliveryItem.findById(idParam(req));
    if (!d) throw notFound('Delivery item');
    if (d.projectId && (await removedIds(d.clerkUserId)).includes(String(d.projectId))) throw new HttpError(409, 'removed', 'This project was removed. Restore it first.');
    if (d.projectId && (await Project.exists({ _id: d.projectId, status: 'cancelled' }))) throw new HttpError(409, 'cancelled', 'This project is cancelled. Reopen it first.');
    const beforeStatus = d.status;
    d.status = b.status;
    if (b.note !== undefined) d.note = b.note;
    await d.save();
    const note = { title: `${d.name}: ${b.status.replace(/_/g, ' ')}`, body: d.note ?? undefined, url: '/portal/projects' };
    await pushNotification(d.clerkUserId, note, 'updates');
    await pushToTeam(d.clerkUserId, note, 'updates', { projectId: d.projectId, strict: true });
    await deliveryChanged(d, beforeStatus, b.status);
    await audit(req, 'delivery.update', d.id, `${d.name} → ${b.status.replace(/_/g, ' ')}`);
    res.json({ data: d });
  } catch (e) { next(e); }
};

export const getOnboarding: RequestHandler = async (req, res, next) => {
  try { res.json({ data: await Onboarding.findOne({ clerkUserId: ownerOf(req) }) }); } catch (e) { next(e); }
};

export const putOnboarding: RequestHandler = async (req, res, next) => {
  try {
    const b = onboardingSaveSchema.parse(req.body);
    const doc = await Onboarding.findOneAndUpdate(
      { clerkUserId: ownerOf(req), completedAt: { $exists: false } },
      { $set: { step: b.step, answers: b.answers } },
      { upsert: true, returnDocument: 'after' },
    ).catch((e: { code?: number }) => {
      // A completed onboarding is final: the filter misses it, the upsert then collides with it (duplicate key).
      // Only that means "already submitted"; any other failure is a real error and goes to the error handler.
      if (e?.code === 11000) return null;
      throw e;
    });
    if (!doc) return void res.status(409).json({ error: { code: 'already_completed', message: 'Onboarding has already been submitted' } });
    res.json({ data: doc });
  } catch (e) { next(e); }
};

export const getOnboardingDetails: RequestHandler = async (req, res, next) => {
  try {
    const doc = await Onboarding.findOne({ clerkUserId: ownerOf(req) });
    res.json({ data: { answers: doc?.details ?? {}, onboardingAnswers: doc?.answers ?? {} } });
  } catch (e) { next(e); }
};

export const putOnboardingDetails: RequestHandler = async (req, res, next) => {
  try {
    const b = detailsSaveSchema.parse(req.body);
    const doc = await Onboarding.findOneAndUpdate({ clerkUserId: ownerOf(req) }, { $set: { details: b.answers } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    res.json({ data: { answers: doc.details } });
  } catch (e) { next(e); }
};

export const postOnboardingComplete: RequestHandler = async (req, res, next) => {
  try {
    const owner = ownerOf(req);
    const current = await Onboarding.findOne({ clerkUserId: owner });
    if (current?.completedAt) throw new HttpError(409, 'already_completed', 'Onboarding has already been submitted');
    if (!current) throw notFound('Onboarding in progress');
    const answers = current.answers as unknown as Map<string, string>;
    const missing = submitProblems((k) => answers.get(k)); // the questions onboarding asks (schemas/onboarding.ts)
    if (missing.length) throw new HttpError(422, 'incomplete', `Still needed: ${missing.join(', ')}`);

    // Not asked in onboarding: the project type defaults to Website, and the main contact and email come from the
    // account. What the client typed wins; Clerk being unavailable just leaves them as sent.
    const fill: Record<string, string> = {};
    if (!answers.get('service')?.trim()) fill['answers.service'] = SERVICE_DEFAULT;
    if (!answers.get('contact')?.trim() || !answers.get('email')?.trim()) {
      const who = (await describeUsers([owner]))[owner];
      if (who?.name && !answers.get('contact')?.trim()) fill['answers.contact'] = who.name;
      if (who?.email && !answers.get('email')?.trim()) fill['answers.email'] = who.email;
    }
    const doc = await Onboarding.findOneAndUpdate({ clerkUserId: owner, completedAt: { $exists: false } }, { $set: { ...fill, completedAt: new Date() } }, { returnDocument: 'after' });
    if (!doc) throw new HttpError(409, 'already_completed', 'Onboarding has already been submitted'); // submitted meanwhile (another tab)

    // The page tells the client their answers go to the team for review: make sure the team hears about it.
    const org = (doc.answers as unknown as Map<string, string>).get('org') ?? 'A client';
    await notifyStaff({ title: `Onboarding submitted: ${org}`, body: 'Their answers are ready to review.', url: `/(app)/client/${owner}` });
    await recordEngagement({ account: owner }, 'onboarding');
    await audit(req, 'onboarding.complete', doc.id, `Onboarding submitted for ${org}`);
    await teamEvent(req, owner, { kind: 'onboarding', summary: 'Submitted the onboarding answers', url: '/portal' });
    // Mirror it on the user's Clerk record. Not fatal: the database record above is what counts.
    await setOnboarded(owner).catch((e) => logger.warn({ source: 'onboarding', err: String(e) }, 'could not mark the Clerk user onboarded'));
    res.json({ data: doc });
  } catch (e) { next(e); }
};

/** Staff: a client's onboarding answers and later project details, read-only. */
export const getStaffOnboarding: RequestHandler = async (req, res, next) => {
  try {
    const id = z.string().min(1).max(100).parse(req.params.clerkUserId);
    const doc = await Onboarding.findOne({ clerkUserId: id }).select('answers details step completedAt updatedAt').lean();
    if (!doc) throw notFound('Onboarding');
    res.json({ data: { answers: doc.answers ?? {}, details: doc.details ?? {}, step: doc.step, completedAt: doc.completedAt ?? null, updatedAt: doc.updatedAt } });
  } catch (e) { next(e); }
};

/** The newsletter's email choice lives on the subscription, so the unsubscribe link and this switch are the same thing. */
async function withNewsletter(id: string, doc: { toObject(): object } | null) {
  const on = await newsletterChoice(id);
  if (on === null) return doc;
  const p = (doc?.toObject() ?? {}) as { emails?: object };
  return { ...p, emails: { ...p.emails, newsletter: on } };
}

export const getPreferences: RequestHandler = async (req, res, next) => {
  try { res.json({ data: await withNewsletter(req.principal!.clerkUserId, await Preference.findOne({ clerkUserId: req.principal!.clerkUserId })) }); } catch (e) { next(e); }
};

export const putPreferences: RequestHandler = async (req, res, next) => {
  try {
    const b = preferencesSchema.parse(req.body), id = req.principal!.clerkUserId;
    if (b.emails?.newsletter !== undefined && !(await chooseNewsletter(id, b.emails.newsletter))) throw new HttpError(422, 'no_address', 'We could not find your email address to send the newsletter to');
    delete b.emails?.newsletter;
    // Dotted keys so a partial save of `emails` or `inbox` changes only the flags that were sent.
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(b)) {
      if (k === 'emails' || k === 'inbox') for (const [ek, ev] of Object.entries(v as Record<string, boolean>)) set[`${k}.${ek}`] = ev;
      else set[k] = v;
    }
    const doc = await Preference.findOneAndUpdate({ clerkUserId: req.principal!.clerkUserId }, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    res.json({ data: await withNewsletter(id, doc) });
  } catch (e) { next(e); }
};
