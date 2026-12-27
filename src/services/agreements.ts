import type { Request } from 'express';
import { audit } from '../lib/audit.js';
import { dayIsOver } from '../lib/dates.js';
import { Contract } from '../models/Admin.js';
import { FileAsset } from '../models/FileAsset.js';
import { Quote, type QuoteDoc } from '../models/Quote.js';
import { paymentStages } from '../catalog/index.js';
import { hashStoredFile } from './fileBytes.js';
import { LEGAL } from './legal.js';
import { day, notify } from './notify.js';
import { releaseHold, useHold } from './offers.js';
import { proposalAccepted } from './projectEmails.js';
import { discountLabel, jmd, latestSent, mirror, versionsOf, type Version } from './proposals.js';
import { notifyStaff } from './push.js';

/**
 * Accepting a proposal and signing a contract. There are two ways in, the emailed page (controllers/proposals.ts, signing.ts) and the
 * portal (controllers/agreements.ts), and one set of rules: these. Each way words the outcome for itself.
 */

/** Who said yes: the name they typed, and for the portal the account they did it from. */
export interface Yes { typedName: string; by?: string }
const evidence = (req: Request, yes: Yes, at: Date) => ({ ip: req.ip ?? '', userAgent: String(req.get('user-agent') ?? '').slice(0, 300), at, ...(yes.by ? { by: yes.by } : {}) });
const where = (yes: Yes) => (yes.by ? 'in the portal' : 'online');

// ---------- proposals ----------

/** What the client is looking at: the version accepted, or else the newest one sent. Never a draft. */
export const shownVersion = (q: QuoteDoc): Version | undefined => (q.acceptedVersion ? versionsOf(q).find((v) => v.n === q.acceptedVersion) : latestSent(q));

/** Why it can't be accepted, or null when it can. */
export function proposalClosed(q: QuoteDoc, v: Version): 'already' | 'not_open' | 'expired' | null {
  if (q.status === 'accepted' || q.status === 'converted') return 'already';
  if (q.status !== 'proposed') return 'not_open';
  return v.validUntil && dayIsOver(v.validUntil) ? 'expired' : null;
}

export type AcceptOutcome = 'accepted' | 'already' | 'not_open' | 'expired' | 'terms_changed' | 'offer_used' | 'changed';

export async function acceptProposal(req: Request, q: QuoteDoc, v: Version, yes: Yes, terms: string | undefined): Promise<{ outcome: AcceptOutcome; quote: QuoteDoc }> {
  const closed = proposalClosed(q, v);
  if (closed) return { outcome: closed, quote: q };
  // What we record has to be what they were shown: the Terms may have changed since they opened the page.
  if (terms !== LEGAL.version) return { outcome: 'terms_changed', quote: q };
  if (!(await useHold(v.offer?.holdId, q.id))) return { outcome: 'offer_used', quote: q };
  // Atomic: only a still-proposed quote, sent as it was when they opened it, can be accepted, so a double submit records once.
  const done = await Quote.findOneAndUpdate(
    { _id: q._id, status: 'proposed', viewTokenHash: q.viewTokenHash },
    { $set: { status: 'accepted', acceptedVersion: v.n, acceptance: { termsVersion: LEGAL.version, name: yes.typedName, ...evidence(req, yes, new Date()) } }, $inc: { __v: 1 } },
    { returnDocument: 'after' },
  );
  if (!done) {
    const now = await Quote.findById(q._id);
    if (now && ['accepted', 'converted'].includes(now.status)) return { outcome: 'already', quote: now };
    await releaseHold(q.id); // it was withdrawn, or sent again, at the same moment
    return { outcome: 'changed', quote: now ?? q };
  }
  // The accepted version becomes the current one (a later unsent draft stays on record, unsent).
  mirror(done, v);
  await done.save();
  await audit(req, 'quote.accept', done.id, `${done.number} version ${v.n} accepted ${where(yes)} by ${yes.typedName}, with Terms version ${LEGAL.version}`, yes.by ?? `client:${done.contact?.email ?? 'unknown'}`);
  await notifyStaff({ title: `Proposal ${done.number} accepted`, body: `${yes.typedName} accepted version ${v.n} (${jmd(v.oneTimeTotal)}).`, url: `/(app)/proposal/${done.id}` });
  await proposalAccepted(done);
  return { outcome: 'accepted', quote: done };
}

/**
 * A quote as its client may see it: what they asked for, then the version we sent. Fields are named one by one, so a draft, a note to
 * ourselves or a new field never reaches them by accident. A version we haven't sent is the team's own.
 */
export function clientQuote(q: QuoteDoc, canAnswer: boolean) {
  const v = q.status === 'requested' ? undefined : shownVersion(q);
  const closed = v && proposalClosed(q, v);
  const state = !v ? (q.status === 'declined' || q.status === 'expired' ? q.status : 'requested') : closed === 'already' ? 'accepted' : closed === 'expired' ? 'expired' : closed ? (q.status === 'expired' ? 'expired' : 'declined') : 'ready';
  const line = (l: { name: string; qty: number; billing: string; lineTotal: number }) => ({ name: l.name, qty: l.qty, billing: l.billing, lineTotal: l.lineTotal });
  const at = q as unknown as { createdAt: Date };
  return {
    _id: q.id as string, number: q.number, title: v ? q.title : undefined, currency: q.currency, createdAt: at.createdAt, projectId: q.projectId ?? undefined, state,
    // Only what was really sent to them can be accepted (not an old quote marked by hand).
    canAnswer: canAnswer && state === 'ready' && !!q.viewTokenHash,
    ...(v ? { version: {
      n: v.n, lines: v.lines.map(line), discount: v.discount, discountLabel: v.discount ? discountLabel(v) : undefined, oneTimeTotal: v.oneTimeTotal, monthlyTotal: v.monthlyTotal, payments: paymentStages(v.oneTimeTotal).map(({ name, when, percent, amount }) => ({ name, when, percent, amount })), upkeep: v.upkeep ?? undefined,
      notes: v.notes ?? undefined, validUntil: v.validUntil ?? undefined, sentAt: v.sentAt ?? undefined,
    } } : {}),
    // Once we start on it the stored lines are our draft, so what they asked for is shown only until then.
    ...(!v && !q.versions?.length ? { asked: { lines: q.lines.map(line), oneTimeTotal: q.oneTimeTotal, monthlyTotal: q.monthlyTotal, toPrice: q.needsQuote.map((n) => n.name) } } : {}),
    ...(state === 'accepted' ? { accepted: { name: q.acceptance?.name ?? undefined, at: q.acceptance?.at ?? undefined, termsVersion: q.acceptance?.termsVersion ?? undefined } } : {}),
  };
}

// ---------- contracts ----------

export type ContractDoc = InstanceType<typeof Contract>;
export const contractFile = (c: ContractDoc) => (c.fileId ? FileAsset.findById(c.fileId).catch(() => null) : Promise.resolve(null));

/** Why it can't be signed online, or null when it can. Paper contracts are marked sent by hand and never had a link. */
export function contractClosed(c: ContractDoc, now = new Date()): 'already' | 'not_open' | 'expired' | null {
  if (c.status === 'signed') return 'already';
  if (c.status !== 'sent' || !c.documentHash) return 'not_open';
  return !c.signTokenExpiresAt || c.signTokenExpiresAt < now ? 'expired' : null;
}

export type SignOutcome = 'signed' | 'already' | 'not_open' | 'expired' | 'unreadable' | 'document_changed' | 'changed';

export async function signContract(req: Request, c: ContractDoc, yes: Yes): Promise<{ outcome: SignOutcome; contract: ContractDoc }> {
  const closed = contractClosed(c);
  if (closed) return { outcome: closed, contract: c };
  const f = await contractFile(c);
  // The file they're signing must be the one we sent: same bytes, same hash.
  const now = f ? await hashStoredFile(f).catch(() => null) : null;
  if (!now) return { outcome: 'unreadable', contract: c };
  const who = c.signer?.email ?? 'unknown', actor = yes.by ?? `client:${who}`;
  if (now !== c.documentHash) {
    const person = c.signer?.name ?? 'The client';
    await audit(req, 'contract.mismatch', c.id, `${person} couldn’t sign "${c.title}": the file isn’t the one that was sent`, actor);
    await notifyStaff({ title: 'A contract can’t be signed', body: `${person} tried to sign “${c.title}”, but the file changed after it was sent. Send it again.`, url: `/(app)/contract/${c.id}` });
    return { outcome: 'document_changed', contract: c };
  }
  const at = new Date();
  // Atomic: only a still-sent contract with this exact link can become signed, so a double submit records once.
  const done = await Contract.findOneAndUpdate(
    { _id: c._id, status: 'sent', signTokenHash: c.signTokenHash },
    { $set: { status: 'signed', signedAt: at, signature: { typedName: yes.typedName, documentHash: now, ...evidence(req, yes, at) } }, $unset: { signTokenHash: 1, signTokenExpiresAt: 1 } },
    { returnDocument: 'after' },
  );
  if (!done) {
    const latest = await Contract.findById(c._id);
    return { outcome: latest?.status === 'signed' ? 'already' : 'changed', contract: latest ?? c };
  }
  await audit(req, 'contract.sign', done.id, `Contract "${done.title}" signed ${where(yes)} by ${yes.typedName} (${who})`, actor);
  await notifyStaff({ title: 'Contract signed', body: `${yes.typedName} signed “${done.title}”.`, url: `/(app)/contract/${done.id}` });
  if (done.signer?.email)
    await notify({
      to: done.signer.email, template: 'contract-signed',
      data: { client_name: done.signer.name ?? yes.typedName, contract_title: done.title, signed_name: yes.typedName, signed_at: day(at), document_hash: now },
      dedupeKey: `contract-signed-${done.id}`,
    });
  return { outcome: 'signed', contract: done };
}

/** A contract as its client may see it. `theirs`: it was sent to the person asking, so they may sign it. */
export function clientContract(c: ContractDoc, theirs: boolean) {
  const closed = contractClosed(c);
  const state = closed === 'already' ? 'signed' : closed === 'expired' ? 'expired' : closed ? 'sent' : 'ready';
  return {
    _id: c.id as string, title: c.title, projectId: c.projectId ?? undefined, state, canAnswer: theirs && state === 'ready', hasFile: !!c.fileId,
    signerEmail: c.signer?.email ?? undefined, sentAt: c.sentAt ?? undefined, signedAt: c.signedAt ?? undefined, signedName: c.signature?.typedName ?? undefined,
    createdAt: (c as unknown as { createdAt: Date }).createdAt,
  };
}
