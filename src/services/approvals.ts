import { env } from '../config/env.js';
import { isLocalClient, portalLink } from '../lib/links.js';
import { apiUrl, newLinkToken } from '../lib/tokens.js';
import { Approval } from '../models/Approval.js';
import type { ProjectEmail } from '../schemas/projectEmails.js';

export type ReviewEmail = Extract<ProjectEmail, { template: 'design-review' | 'final-review' }>;
export const isReview = (b: ProjectEmail): b is ReviewEmail => b.template === 'design-review' || b.template === 'final-review';
export const FINAL_TITLE = 'The finished website';
const LINK_DAYS = 90;

/** True when these exact words went out and are still waiting for an answer. */
export const stillWaiting = (projectId: string, words: string) => Approval.exists({ projectId, words, status: 'pending', emailedAt: { $exists: true } });

/**
 * Records the question a review email asks, and gives the link that answers it: the project in the portal, or a private page for
 * a client without an account. Null when it can't be answered online: an account's project sent to another address, where only the
 * account may answer. An unanswered question about the same thing is replaced.
 */
export async function askForApproval(p: { id: string; clerkUserId: string; status: string }, b: ReviewEmail, o: { to: string; own: boolean; words: string }) {
  const local = isLocalClient(p.clerkUserId);
  if (!p.id || (!local && !o.own)) return null;
  // Pitches aren't in the portal, and the portal can be offline: then the client needs the page too.
  const page = local || !env.PORTAL_ENABLED || p.status === 'pitch';
  const link = page ? newLinkToken() : null;
  const url = link ? apiUrl(`/api/review/${link.token}`) : portalLink(`/projects/${p.id}`, p.clerkUserId);
  if (!url) return null;
  const title = b.template === 'design-review' ? b.deliverable : FINAL_TITLE;
  const a = await Approval.create({
    projectId: p.id, clerkUserId: p.clerkUserId, kind: b.template, title, sentTo: o.to, words: o.words,
    previewUrl: b.template === 'design-review' ? b.previewUrl : b.stagingUrl, reviewBy: b.template === 'design-review' ? b.reviewBy : undefined,
    ...(link ? { tokenHash: link.hash, tokenExpiresAt: new Date(Date.now() + LINK_DAYS * 86_400_000) } : {}),
  });
  await Approval.updateMany({ _id: { $ne: a._id }, projectId: p.id, kind: b.template, title, status: 'pending' }, { $set: { status: 'replaced' } });
  return { approval: a, url, page };
}
