import type { Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { canSeeProject, idParam, isStaff, limitedProjects, objectId, ownerOf } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { calendarDay } from '../lib/dates.js';
import { HttpError, forbidden, notFound } from '../lib/errors.js';
import { sendPage } from '../lib/page.js';
import { hashToken, linkTokenShape } from '../lib/tokens.js';
import { Approval, type ApprovalDoc } from '../models/Approval.js';
import { Project } from '../models/Work.js';
import { bannedLink } from '../services/bans.js';
import { describeUsers } from '../services/identity.js';
import { day } from '../services/notify.js';
import { sendAnswerEmail } from '../services/projectEmails.js';
import { notifyStaff } from '../services/push.js';
import { teamEvent } from '../services/teamEvents.js';

/** Clients approve a design or the finished website, or ask for changes: in the portal, or on a private page without an account. */
const NOTE_MAX = 2000;
const note = z.string().trim().min(1).max(NOTE_MAX);
const answerSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approved') }).strict(),
  z.object({ decision: z.literal('changes'), note }).strict(),
]);
type Decision = z.infer<typeof answerSchema>;

/** The account's owner, or a team Admin they chose. Everyone else on the team can look. */
const mayAnswer = (req: Request) => !isStaff(req) && (req.principal!.orgRole !== 'member' || !!req.principal!.teamAdmin);

function shown(a: ApprovalDoc, staff: boolean, canAnswer: boolean) {
  return {
    _id: a.id, projectId: String(a.projectId), kind: a.kind, title: a.title, previewUrl: a.previewUrl, reviewBy: a.reviewBy, status: a.status, createdAt: a.createdAt,
    answer: a.answer ? { name: a.answer.name, note: a.answer.note, at: a.answer.at } : undefined,
    ...(staff ? { sentTo: a.sentTo } : { canAnswer: canAnswer && a.status === 'pending' }),
  };
}

export const getApprovals: RequestHandler = async (req, res, next) => {
  try {
    const staff = isStaff(req);
    const q = z.object({ projectId: objectId.optional() }).parse({ projectId: req.query.projectId });
    const filter: Record<string, unknown> = { status: { $nin: ['replaced', ...(staff ? [] : ['withdrawn'])] } };
    if (staff) Object.assign(filter, q.projectId ? { projectId: q.projectId } : {});
    else {
      // The same projects this person sees in the portal: never a pitch, and only theirs when the owner limited them.
      const only = limitedProjects(req);
      const mine = (await Project.find({ clerkUserId: ownerOf(req), status: { $ne: 'pitch' }, removedAt: null, ...(only ? { _id: { $in: only } } : {}) }).select('_id').lean()).map((p) => String(p._id));
      Object.assign(filter, { clerkUserId: ownerOf(req), projectId: { $in: q.projectId ? mine.filter((id) => id === q.projectId) : mine } });
    }
    const rows = await Approval.find(filter).sort({ createdAt: -1 }).limit(100);
    res.json({ data: rows.map((a) => shown(a, staff, mayAnswer(req))) });
  } catch (e) { next(e); }
};

const TAKEN = 'This was already answered, or it’s no longer open';
/** Saves the one and only answer (two at once: the first wins), then tells staff and sends the client their copy. */
async function record(req: Request, match: Record<string, unknown>, d: Decision, who: { name: string; by: string }, pageUrl?: string): Promise<ApprovalDoc | null> {
  const a = await Approval.findOneAndUpdate(
    { ...match, status: 'pending' },
    { $set: { status: d.decision, answer: { name: who.name, note: d.decision === 'changes' ? d.note : undefined, at: new Date(), by: who.by, ip: req.ip ?? '' } } },
    { returnDocument: 'after' },
  );
  if (!a) return null;
  const p = await Project.findById(a.projectId);
  const yes = d.decision === 'approved', what = `${a.title}${p ? ` for ${p.name}` : ''}`;
  await audit(req, yes ? 'approval.approve' : 'approval.changes', a.projectId, `${who.name} ${yes ? 'approved' : 'asked for changes to'} ${what}`, who.by);
  await notifyStaff({ title: `${yes ? 'Approved' : 'Changes asked for'}: ${a.title}`.slice(0, 200), body: `${who.name}${p ? `, ${p.name}` : ''}${d.decision === 'changes' ? `: ${d.note.slice(0, 200)}` : ''}`, url: `/(app)/project/${String(a.projectId)}` });
  if (p) await sendAnswerEmail(p, a, pageUrl);
  return a;
}

export const postAnswer: RequestHandler = async (req, res, next) => {
  try {
    const d = answerSchema.parse(req.body);
    const a = await Approval.findOne({ _id: idParam(req), clerkUserId: ownerOf(req) });
    if (!a || isStaff(req) || !canSeeProject(req, a.projectId) || !(await Project.exists({ _id: a.projectId, clerkUserId: ownerOf(req), status: { $ne: 'pitch' }, removedAt: null }))) throw notFound('Review');
    if (!mayAnswer(req)) throw forbidden();
    const me = req.principal!.clerkUserId;
    const person = (await describeUsers([me]).catch(() => ({}) as Awaited<ReturnType<typeof describeUsers>>))[me];
    const done = await record(req, { _id: a._id, clerkUserId: ownerOf(req) }, d, { name: person?.name || person?.email || 'The client', by: me });
    if (!done) throw new HttpError(409, 'already_answered', TAKEN);
    await teamEvent(req, done.clerkUserId, { kind: 'approval', summary: `${d.decision === 'approved' ? 'Approved' : 'Asked for changes to'} ${done.title}`, projectId: done.projectId, url: `/portal/projects/${String(done.projectId)}` });
    res.json({ data: shown(done, false, true) });
  } catch (e) { next(e); }
};

/** Staff take a question back: it was sent by mistake, or the client answered another way. */
export const postWithdraw: RequestHandler = async (req, res, next) => {
  try {
    const id = idParam(req);
    const a = await Approval.findOneAndUpdate({ _id: id, status: 'pending' }, { $set: { status: 'withdrawn' } }, { returnDocument: 'after' });
    if (!a) throw (await Approval.exists({ _id: id })) ? new HttpError(409, 'already_answered', TAKEN) : notFound('Review');
    await audit(req, 'approval.withdraw', a.projectId, `Withdrew the review of ${a.title}`);
    res.json({ data: shown(a, true, false) });
  } catch (e) { next(e); }
};

// ---------- the private page ----------

const home = { href: env.APP_URL, label: 'Go to hectyk.com' };
const invalidLink = (res: Response) => sendPage(res, 404, { title: 'This link isn’t valid', body: 'It may have expired or been replaced by a newer one. Ask us to send it again.', tone: 'warn', link: home });

async function forToken(raw: unknown) {
  const token = String(raw ?? '');
  if (!linkTokenShape.test(token)) return null;
  return Approval.findOne({ tokenHash: hashToken(token), tokenExpiresAt: { $gt: new Date() }, status: { $ne: 'replaced' } });
}
const answered = (a: ApprovalDoc) => a.status === 'withdrawn' ? 'We took this review back, so there is nothing to answer.'
  : `${a.answer?.name ?? 'You'} ${a.status === 'approved' ? 'approved this' : 'asked for changes'} on ${day(a.answer?.at ?? new Date())}. Thank you.`;

export const getReviewPage: RequestHandler = async (req, res, next) => {
  try {
    const a = await forToken(req.params.token);
    if (!a) return invalidLink(res);
    const p = await Project.findById(a.projectId).select('name clerkUserId').lean();
    if (a.status === 'pending' && await bannedLink(res, { account: p?.clerkUserId, email: a.sentTo })) return;
    const base = {
      title: a.title, secondaryLink: { href: a.previewUrl, label: 'Open the preview', newTab: true },
      facts: [...(p ? [{ label: 'Project', value: p.name }] : []), { label: 'Sent', value: day(a.createdAt) }, ...(a.reviewBy ? [{ label: 'Please answer by', value: calendarDay(a.reviewBy) }] : [])],
    };
    if (a.status !== 'pending') return sendPage(res, 200, { ...base, body: answered(a), note: a.answer?.note ? `Your changes: ${a.answer.note}` : undefined });
    const here = `${req.baseUrl}${req.path.replace(/\/$/, '')}`;
    const name = { name: 'typedName', label: 'Your full name', type: 'text' as const, required: true, maxLength: 120, autocomplete: 'name' };
    sendPage(res, 200, {
      ...base,
      body: a.kind === 'final-review' ? 'Your website is finished. Check every page on your phone and computer, then tell us if we can go ahead.' : 'Look at the preview, then approve it or ask for changes.',
      form: { action: `${here}/approve`, label: 'Approve', fields: [name] },
      secondForm: { title: 'Want something changed?', action: `${here}/changes`, label: 'Ask for changes', fields: [name, { name: 'note', label: 'What should we change?', type: 'textarea', required: true, maxLength: NOTE_MAX }] },
    });
  } catch (e) { next(e); }
};

const typedName = z.string().trim().min(2).max(120);
const pageAnswer = (decision: Decision['decision']): RequestHandler => async (req, res, next) => {
  try {
    const a = await forToken(req.params.token);
    if (!a) return invalidLink(res);
    if (a.status !== 'pending') return sendPage(res, 200, { title: 'Already answered', body: answered(a), link: home });
    if (await bannedLink(res, { account: a.clerkUserId, email: a.sentTo })) return;
    const b = z.object({ typedName, note: decision === 'changes' ? note : z.any() }).safeParse(req.body ?? {});
    if (!b.success) return sendPage(res, 422, { title: 'Almost there', body: `Type your full name${decision === 'changes' ? ' and what you’d like changed' : ''}. Use your browser’s Back button to try again.`, tone: 'warn' });
    const d: Decision = decision === 'approved' ? { decision } : { decision, note: String(b.data.note) };
    const page = `${env.API_PUBLIC_URL?.replace(/\/$/, '')}/api/review/${String(req.params.token)}`;
    const done = await record(req, { _id: a._id, tokenHash: hashToken(String(req.params.token)) }, d, { name: b.data.typedName, by: `client:${a.sentTo}` }, page);
    if (!done) return sendPage(res, 200, { title: 'Already answered', body: 'Thank you. We have your answer.', link: home });
    sendPage(res, 200, decision === 'approved'
      ? { title: 'Approved. Thank you.', body: `You approved ${done.title.replace(/^The /, 'the ')}. We’ll take it from here.`, link: home }
      : { title: 'Got it. Thank you.', body: 'We have your changes. We’ll send you the next version when it’s ready.', link: home });
  } catch (e) { next(e); }
};
export const postReviewApprove = pageAnswer('approved');
export const postReviewChanges = pageAnswer('changes');
