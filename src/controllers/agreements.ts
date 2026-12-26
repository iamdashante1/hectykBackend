import type { Request, RequestHandler } from 'express';
import { z } from 'zod';
import { canSeeProject, idParam, isStaff, limitedProjects, ownerOf } from '../lib/access.js';
import { HttpError, forbidden, notFound } from '../lib/errors.js';
import { apiUrl, signPath } from '../lib/tokens.js';
import { canSeeInvoices } from '../middleware/auth.js';
import { Contract } from '../models/Admin.js';
import { Quote, type QuoteDoc } from '../models/Quote.js';
import { acceptProposal, clientContract, clientQuote, contractFile, shownVersion, signContract, type AcceptOutcome, type ContractDoc, type SignOutcome } from '../services/agreements.js';
import { privateFileUrl } from '../services/fileBytes.js';
import { getUserEmail } from '../services/identity.js';
import { LEGAL } from '../services/legal.js';

/**
 * Proposals & contracts in the client portal. The account's owner accepts and signs; people with invoice access can look; anyone else
 * sees only the requests they sent. Drafts are never here (services/agreements.ts decides what a client is shown).
 */
const isOwner = (req: Request) => !isStaff(req) && req.principal!.orgRole !== 'member';

/** The quotes this client may see: the account's, or only their own for a member who can't see its prices. */
export function visibleQuotes(req: Request): Record<string, unknown> {
  const account = ownerOf(req);
  // Staff write proposals for a client (clientId); the client's own requests carry clerkUserId.
  const mine = { clerkUserId: account, openedBy: req.principal!.clerkUserId };
  if (!canSeeInvoices(req.principal)) return mine;
  const all = { $or: [{ clerkUserId: account }, { clerkUserId: { $exists: false }, clientId: account }] };
  const only = limitedProjects(req);
  return only ? { $or: [mine, { ...all, projectId: { $in: only } }] } : all;
}
/** One we drafted ourselves isn't theirs to know about until it's sent. */
export const known = (q: QuoteDoc) => !!q.clerkUserId || (q.status !== 'requested' && !!shownVersion(q));

async function contractsFor(req: Request): Promise<ContractDoc[]> {
  if (!canSeeInvoices(req.principal)) return [];
  const all = await Contract.find({ clientId: ownerOf(req), status: { $in: ['sent', 'signed'] } }).sort({ createdAt: -1 }).limit(100);
  return limitedProjects(req) ? all.filter((c) => canSeeProject(req, c.projectId)) : all;
}
/** A contract is for the person it was addressed to. Nobody else signs in their place, not even the account's owner. */
async function addressedToMe(req: Request): Promise<(c: ContractDoc) => boolean> {
  const email = isOwner(req) ? (await getUserEmail(req.principal!.clerkUserId))?.toLowerCase() : undefined;
  return (c) => !!email && c.signer?.email === email;
}
const clientOnly = (req: Request) => { if (isStaff(req)) throw forbidden('This is the client’s side'); };

async function quote(req: Request) {
  clientOnly(req);
  const q = await Quote.findOne({ _id: idParam(req), ...visibleQuotes(req) });
  const v = q && known(q) && q.status !== 'requested' ? shownVersion(q) : undefined;
  if (!q || !v) throw notFound('Proposal');
  return { q, v };
}
async function contract(req: Request) {
  clientOnly(req);
  const id = idParam(req), c = (await contractsFor(req)).find((x) => x.id === id);
  if (!c) throw notFound('Contract');
  return c;
}

export const getAgreements: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    const [quotes, contracts] = await Promise.all([Quote.find(visibleQuotes(req)).sort({ createdAt: -1 }).limit(100), contractsFor(req)]);
    const mine = contracts.some((c) => c.status === 'sent') ? await addressedToMe(req) : () => false;
    res.json({ data: { terms: LEGAL.version, proposals: quotes.filter(known).map((q) => clientQuote(q, isOwner(req))), contracts: contracts.map((c) => clientContract(c, mine(c))) } });
  } catch (e) { next(e); }
};

/** Links to the documents last five minutes, like every file in the portal. */
export const getProposalFile: RequestHandler = async (req, res, next) => {
  try {
    const { q, v } = await quote(req), s = signPath(`quote-pdf:${q.id}:${v.n}`, 300);
    const url = apiUrl(`/api/proposal-pdf/${q.id}/${v.n}?exp=${s.exp}&sig=${s.sig}&download=1`);
    if (!url) throw new HttpError(503, 'links_unconfigured', 'We can’t make that PDF right now. Please try again later.');
    res.json({ data: { url } });
  } catch (e) { next(e); }
};
export const getContractFile: RequestHandler = async (req, res, next) => {
  try {
    const c = await contract(req), f = await contractFile(c);
    if (!f) throw notFound('Document');
    if (c.status === 'sent' && !c.viewedAt && isOwner(req)) await Contract.updateOne({ _id: c._id, viewedAt: { $exists: false } }, { $set: { viewedAt: new Date() } });
    res.json({ data: { url: privateFileUrl(f, 300, true) } });
  } catch (e) { next(e); }
};

const yes = { typedName: z.string().trim().min(2, 'Type your full name').max(120), agree: z.literal(true) };
const acceptBody = z.object({ ...yes, version: z.number().int().min(1), terms: z.string().max(20) }).strict();
const signBody = z.object(yes).strict();
const CHANGED = 'We sent a newer version. Reload the page to read it first.';
const REFUSED: Record<Exclude<AcceptOutcome | SignOutcome, 'accepted' | 'signed'>, [number, string]> = {
  already: [409, 'This was already answered. Reload the page to see it.'],
  not_open: [409, 'This can’t be answered here any more. Contact us and we’ll pick it up again.'],
  expired: [409, 'This has expired. Ask us to refresh it.'],
  terms_changed: [409, 'We updated our Terms after you opened this page. Reload it to see the new version, then accept.'],
  offer_used: [409, 'The promo in this price was already used on another proposal. Contact us and we’ll send a new one.'],
  changed: [409, CHANGED],
  document_changed: [409, 'The document is different from the one we sent, so it can’t be signed. We’ve been told and will send you the current version.'],
  unreadable: [503, 'We couldn’t check the document, so nothing was signed. Please try again in a few minutes.'],
};
const refuse = (o: keyof typeof REFUSED) => new HttpError(REFUSED[o][0], o, REFUSED[o][1]);

export const postAccept: RequestHandler = async (req, res, next) => {
  try {
    const { q, v } = await quote(req);
    if (!isOwner(req)) throw forbidden('Only the account owner can accept a proposal');
    const b = acceptBody.parse(req.body);
    if (b.version !== v.n) throw refuse('changed');
    if (q.status === 'proposed' && !q.viewTokenHash) throw refuse('not_open');
    const { outcome, quote: done } = await acceptProposal(req, q, v, { typedName: b.typedName, by: req.principal!.clerkUserId }, b.terms);
    if (outcome !== 'accepted') throw refuse(outcome);
    res.json({ data: clientQuote(done, true) });
  } catch (e) { next(e); }
};

export const postSign: RequestHandler = async (req, res, next) => {
  try {
    const c = await contract(req);
    if (!isOwner(req)) throw forbidden('Only the account owner can sign a contract');
    const b = signBody.parse(req.body);
    if (c.status === 'sent' && c.documentHash && !(await addressedToMe(req))(c)) throw new HttpError(403, 'other_signer', `This contract was sent to ${c.signer?.email} to sign.`);
    const { outcome, contract: done } = await signContract(req, c, { typedName: b.typedName, by: req.principal!.clerkUserId });
    if (outcome !== 'signed') throw refuse(outcome);
    res.json({ data: clientContract(done, true) });
  } catch (e) { next(e); }
};
