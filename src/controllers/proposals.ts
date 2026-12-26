import type { Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { catalog } from '../catalog/index.js';
import { env } from '../config/env.js';
import { idParam } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { dayIsOver } from '../lib/dates.js';
import { HttpError, notFound } from '../lib/errors.js';
import { sendPage } from '../lib/page.js';
import { apiUrl, hashToken, linkTokenShape, newLinkToken, pathSignatureValid, signPath } from '../lib/tokens.js';
import { formatRef, nextSeq } from '../models/Counter.js';
import { Quote, type QuoteDoc } from '../models/Quote.js';
import { bannedLink, refuseIfBanned } from '../services/bans.js';
import { LEGAL } from '../services/legal.js';
import { day, notify } from '../services/notify.js';
import { notifyStaff, pushNotification } from '../services/push.js';
import { proposalAccepted } from '../services/projectEmails.js';
import { offerForProposal, quoteOwner, releaseHold, useHold, type Who } from '../services/offers.js';
import { currentOf, discountLabel, ensureVersions, jmd, latestSent, mirror, priceVersion, proposalTitle, renderProposalPdf, versionsOf, type Version } from '../services/proposals.js';
import { acceptFormSchema, staffProposalSchema, versionSchema } from '../schemas/quotes.js';

/**
 * The proposal builder (staff) and the client's review page (no account). A version is a draft until it is sent; sending
 * freezes it and emails a link that lasts 90 days. The client accepts a specific sent version by typing their name.
 */
const LINK_DAYS = 90;
/** Terms, section 5: valid for 30 days unless the proposal says otherwise. */
const VALID_DAYS = 30;
const inThirtyDays = () => new Date(Date.now() + VALID_DAYS * 86_400_000);
const TERMS = { text: 'Terms & Conditions', href: `${env.APP_URL.replace(/\/$/, '')}/legal/terms` };
const home = { href: env.APP_URL, label: 'Go to hectyk.com' };
const nParam = (req: Request) => { const r = z.coerce.number().int().min(1).max(1000).safeParse(req.params.n); if (!r.success) throw notFound('Version'); return r.data; };

async function load(req: Request) {
  const q = await Quote.findById(idParam(req));
  if (!q) throw notFound('Quote');
  return q;
}

/** Staff build a proposal from scratch for a client (or any contact). It starts as draft version 1. */
export const postStaffProposal: RequestHandler = async (req, res, next) => {
  try {
    const b = staffProposalSchema.parse(req.body);
    if (b.carePlanId && !catalog.carePlans.some((c) => c.id === b.carePlanId)) throw new HttpError(422, 'invalid_care_plan', 'Unknown care plan');
    const promo = await promoFor(b, { account: b.clientId, email: b.contact.email });
    const discount = promo?.discount ?? b.discount;
    const p = priceVersion({ ...b, discount });
    const v: Version = { n: 1, tierId: b.tierId, items: b.items, customLines: b.customLines, lines: p.lines, discount, offer: promo?.offer, oneTimeTotal: p.oneTimeTotal, monthlyTotal: p.monthlyTotal, catalogVersion: p.catalogVersion, notes: b.notes, validUntil: within(b.validUntil, promo?.offer), createdBy: req.principal!.clerkUserId };
    const q = await Quote.create({
      number: formatRef('Q', await nextSeq('quote')), title: b.title, clientId: b.clientId,
      tierId: b.tierId, lines: p.lines, oneTimeTotal: p.oneTimeTotal, monthlyTotal: p.monthlyTotal, catalogVersion: p.catalogVersion,
      estimateKind: 'fixed', growthModule: b.growthModule, carePlanId: b.carePlanId, included: p.included, needsQuote: p.needsQuote,
      contact: b.contact, status: 'requested', versions: [v], currentVersion: 1,
    });
    await audit(req, 'quote.create', q.id, `${q.number} drafted for ${b.contact.name}`);
    res.status(201).json({ data: q });
  } catch (e) { next(e); }
};

/** The promo asked for, checked and priced here. It isn't combined with a discount typed by hand. */
async function promoFor(b: { useOffer?: boolean; discount?: number; tierId: string }, who: Who, quoteId?: string) {
  if (!b.useOffer) return null;
  if (b.discount) throw new HttpError(422, 'offer_not_combined', 'A promo can’t be combined with another discount');
  return offerForProposal(who, b.tierId, quoteId);
}
/** A price with a promo in it can't be accepted after the date it is held until. */
const within = (d: Date | null | undefined, offer?: { until: Date }) => (offer && (!d || d > offer.until) ? offer.until : (d ?? undefined));

const BUILDABLE = ['requested', 'proposed', 'declined', 'expired'];

/** Next version: copies the current one, with the changes asked for. Refused while an unsent draft exists (edit that). */
export const postVersion: RequestHandler = async (req, res, next) => {
  try {
    const b = versionSchema.parse(req.body ?? {});
    const q = await load(req);
    if (!BUILDABLE.includes(q.status)) throw new HttpError(409, 'invalid_state', `A ${q.status} proposal can’t get a new version`);
    const cur = currentOf(q);
    if (!cur.sentAt) throw new HttpError(409, 'draft_exists', `Version ${cur.n} hasn’t been sent yet: edit it instead`);
    ensureVersions(q);
    const built = await buildVersion(q, cur, b, versionsOf(q).length + 1, req.principal!.clerkUserId);
    q.versions.push(built.v);
    mirror(q, built.v);
    q.set('needsQuote', built.needsQuote);
    if (b.title) q.title = b.title;
    await q.save();
    await audit(req, 'quote.version', q.id, `${q.number} version ${built.v.n} drafted`);
    res.status(201).json({ data: q });
  } catch (e) { next(e); }
};

/** Edits the current version while it's still a draft. A sent version never changes. */
export const patchVersion: RequestHandler = async (req, res, next) => {
  try {
    const b = versionSchema.parse(req.body ?? {});
    const n = nParam(req);
    const q = await load(req);
    if (!BUILDABLE.includes(q.status)) throw new HttpError(409, 'invalid_state', `A ${q.status} proposal can’t be edited`);
    const cur = currentOf(q);
    if (cur.n !== n) throw new HttpError(409, 'not_current', `Only the current version (${cur.n}) can be edited`);
    if (cur.sentAt) throw new HttpError(409, 'version_sent', `Version ${n} was sent and can’t change: make a new version`);
    ensureVersions(q);
    const built = await buildVersion(q, cur, b, n, req.principal!.clerkUserId);
    const i = q.versions.findIndex((v) => v.n === n);
    q.set(`versions.${i}`, { ...built.v, createdAt: cur.createdAt ?? new Date() });
    mirror(q, built.v);
    q.set('needsQuote', built.needsQuote);
    if (b.title) q.title = b.title;
    await q.save();
    await audit(req, 'quote.edit', q.id, `${q.number} version ${n} edited`);
    res.json({ data: q });
  } catch (e) { next(e); }
};

async function buildVersion(q: QuoteDoc, base: Version, b: z.infer<typeof versionSchema>, n: number, by: string) {
  // Left out, the promo is kept as it was, unless a discount was typed in its place.
  const useOffer = b.useOffer ?? (b.discount === undefined && !!base.offer);
  const promo = await promoFor({ useOffer, discount: b.discount, tierId: b.tierId ?? base.tierId }, quoteOwner(q), q.id);
  const input = {
    tierId: b.tierId ?? base.tierId, items: b.items ?? base.items, customLines: b.customLines ?? base.customLines,
    discount: promo?.discount ?? b.discount ?? (base.offer ? 0 : base.discount), growthModule: b.growthModule ?? q.growthModule ?? undefined, // their Momentum module makes some add-ons free
  };
  const p = priceVersion(input);
  if (b.growthModule) q.growthModule = b.growthModule;
  // A date carried over from an earlier version may have passed since: it starts again.
  const carried = base.validUntil && dayIsOver(base.validUntil) ? inThirtyDays() : base.validUntil;
  const v: Version = {
    n, tierId: input.tierId, items: input.items, customLines: input.customLines, lines: p.lines, discount: input.discount, offer: promo?.offer,
    oneTimeTotal: p.oneTimeTotal, monthlyTotal: p.monthlyTotal, catalogVersion: p.catalogVersion,
    notes: b.notes === null ? undefined : (b.notes ?? base.notes ?? undefined),
    validUntil: within(b.validUntil === null ? undefined : (b.validUntil ?? carried), promo?.offer), createdBy: by,
  };
  return { v, needsQuote: p.needsQuote };
}

/** Freezes the current version and emails the client a review link (a fresh link each time; older links stop working). */
export const postSend: RequestHandler = async (req, res, next) => {
  try {
    if (!apiUrl('/')) throw new HttpError(503, 'links_unconfigured', 'Sending proposals needs API_PUBLIC_URL set on the server');
    const q = await load(req);
    if (!BUILDABLE.includes(q.status)) throw new HttpError(409, 'invalid_state', `A ${q.status} proposal can’t be sent`);
    const cur = currentOf(q);
    if (cur.sentAt) throw new HttpError(409, 'version_sent', `Version ${cur.n} was already sent: make a new version to send changes`);
    if (!cur.lines.length) throw new HttpError(422, 'empty_proposal', 'Add at least one line with a price first');
    if (cur.validUntil && dayIsOver(cur.validUntil)) throw new HttpError(422, 'expired_date', 'The “valid until” date has passed');
    await refuseIfBanned(quoteOwner(q));
    ensureVersions(q);
    const i = q.versions.findIndex((v) => v.n === cur.n);
    q.versions[i]!.sentAt = new Date();
    if (!cur.validUntil) q.versions[i]!.validUntil = cur.validUntil = inThirtyDays();
    const { token, hash } = newLinkToken();
    q.viewTokenHash = hash;
    q.viewTokenExpiresAt = new Date(Date.now() + LINK_DAYS * 86_400_000);
    q.status = 'proposed';
    // Agreed once, then declined, and now a new offer: the earlier yes doesn't count for it.
    q.set({ acceptedVersion: undefined, acceptance: undefined });
    await q.save();
    const viewUrl = apiUrl(`/api/proposal/${token}`)!;
    const account = quoteOwner(q).account ?? undefined;
    const email = await notify({
      to: q.contact!.email, template: 'proposal',
      // The template's button points at dashboard_url; here that is the proposal itself.
      data: { proposal_ref: `${q.number} v${cur.n}`, project_name: proposalTitle(q), proposal_total: jmd(cur.oneTimeTotal), currency: q.currency ?? 'JMD', proposal_expires: day(cur.validUntil), proposal_url: viewUrl, dashboard_url: viewUrl },
      dedupeKey: `proposal-${q.id}-v${cur.n}`, recipientId: account,
    });
    await pushNotification(account, { title: `Proposal ${q.number} is ready`, url: '/portal' }, 'updates');
    await audit(req, 'quote.send', q.id, `${q.number} version ${cur.n} sent to ${q.contact!.email}`);
    res.json({ data: { quote: q, viewUrl, email: email.status } });
  } catch (e) { next(e); }
};

/** A 5-minute PDF link for the app (it opens in the phone's browser, which can't send our auth header). */
export const getPdfLink: RequestHandler = async (req, res, next) => {
  try {
    const q = await load(req);
    const n = nParam(req);
    if (!versionsOf(q).some((v) => v.n === n)) throw notFound('Version');
    const s = signPath(`quote-pdf:${q.id}:${n}`, 300);
    const url = apiUrl(`/api/proposal-pdf/${q.id}/${n}?exp=${s.exp}&sig=${s.sig}`);
    if (!url) throw new HttpError(503, 'links_unconfigured', 'PDF links need API_PUBLIC_URL set on the server');
    res.json({ data: { url, expiresInSeconds: 300 } });
  } catch (e) { next(e); }
};

async function sendPdf(res: Response, q: QuoteDoc, v: Version) {
  const pdf = await renderProposalPdf(q, v);
  res.status(200).type('application/pdf').set({ 'Content-Disposition': `inline; filename="${q.number}-v${v.n}.pdf"`, 'Cache-Control': 'private, no-store' }).send(pdf);
}

export const getSignedPdf: RequestHandler = async (req, res, next) => {
  try {
    const n = Number(req.params.n);
    const id = String(req.params.id);
    if (!/^[a-f0-9]{24}$/i.test(id) || !Number.isInteger(n) || !pathSignatureValid(`quote-pdf:${id}:${n}`, req.query.exp, req.query.sig))
      return sendPage(res, 404, { title: 'This link has expired', body: 'PDF links last five minutes. Open it again from the app.', tone: 'warn' });
    const q = await Quote.findById(id);
    const v = q && versionsOf(q).find((x) => x.n === n);
    if (!q || !v) return sendPage(res, 404, { title: 'Not found', body: 'This proposal version doesn’t exist.', tone: 'warn' });
    await sendPdf(res, q, v);
  } catch (e) { next(e); }
};

// ---------- public: the client's review page ----------

const invalidLink = (res: Response) => sendPage(res, 404, { title: 'This link isn’t valid', body: 'It may have expired or been replaced by a newer version. Ask us to send it again.', tone: 'warn', link: home });

async function forToken(raw: unknown) {
  const token = String(raw ?? '');
  if (!linkTokenShape.test(token)) return null;
  const q = await Quote.findOne({ viewTokenHash: hashToken(token) });
  if (!q || !q.viewTokenExpiresAt || q.viewTokenExpiresAt < new Date()) return null;
  return q;
}
/** What the client is looking at: the version accepted, or else the newest one sent. */
const shown = (q: QuoteDoc) => (q.acceptedVersion ? versionsOf(q).find((v) => v.n === q.acceptedVersion) : latestSent(q));

export const getProposalPage: RequestHandler = async (req, res, next) => {
  try {
    const q = await forToken(req.params.token);
    const v = q && shown(q);
    if (!q || !v) return invalidLink(res);
    const facts = [
      ...v.lines.map((l) => ({ label: `${l.name}${l.qty > 1 ? ` × ${l.qty}` : ''}`, value: `${jmd(l.lineTotal)}${l.billing === 'monthly' ? ' /mo' : ''}` })),
      ...(v.discount ? [{ label: discountLabel(v), value: `-${jmd(v.discount)}` }] : []),
      { label: 'One-time total (JMD)', value: jmd(v.oneTimeTotal), strong: true },
      ...(v.monthlyTotal ? [{ label: 'Monthly (JMD)', value: `${jmd(v.monthlyTotal)} /mo`, strong: true }] : []),
    ];
    const pdf = { href: `${req.baseUrl}${req.path.replace(/\/$/, '')}/pdf`, label: 'Download PDF' };
    const base = { title: proposalTitle(q), facts, secondaryLink: pdf };
    if (q.status === 'accepted' || q.status === 'converted')
      return sendPage(res, 200, { ...base, body: `You accepted version ${q.acceptedVersion} on ${day(q.acceptance?.at ?? new Date())}. Thank you. We’ll be in touch with next steps.` });
    if (await bannedLink(res, quoteOwner(q))) return;
    if (q.status !== 'proposed') return sendPage(res, 200, { ...base, tone: 'warn', body: `This proposal is ${q.status}. Reply to our email if you’d like to pick it up again.` });
    if (v.validUntil && dayIsOver(v.validUntil)) return sendPage(res, 200, { ...base, tone: 'warn', body: `This proposal was valid until ${day(v.validUntil)}. Reply to our email and we’ll refresh it.` });
    sendPage(res, 200, {
      ...base,
      body: `Proposal ${q.number}, version ${v.n}, for ${q.contact?.name ?? 'you'}.${v.validUntil ? ` Valid until ${day(v.validUntil)}.` : ''}`,
      note: v.notes ?? undefined,
      form: {
        action: req.originalUrl, label: 'Accept this proposal',
        fields: [
          { name: 'typedName', label: 'Your full name', type: 'text', required: true, maxLength: 120, autocomplete: 'name' },
          { name: 'agree', label: `I accept this proposal, including its prices, and the ${TERMS.text} (version ${LEGAL.version}). I understand an invoice follows and payment is by bank transfer.`, link: TERMS, type: 'checkbox', required: true },
          { name: 'terms', type: 'hidden', value: LEGAL.version },
        ],
      },
    });
  } catch (e) { next(e); }
};

export const postProposalAccept: RequestHandler = async (req, res, next) => {
  try {
    const q = await forToken(req.params.token);
    const v = q && shown(q);
    if (!q || !v) return invalidLink(res);
    if (q.status === 'accepted' || q.status === 'converted') return sendPage(res, 200, { title: 'Already accepted', body: 'Thank you. We’ll be in touch with next steps.', link: home });
    if (await bannedLink(res, quoteOwner(q))) return;
    if (q.status !== 'proposed') return sendPage(res, 409, { title: 'This proposal isn’t open', body: `It is ${q.status}. Reply to our email if you’d like to pick it up again.`, tone: 'warn', link: home });
    if (v.validUntil && dayIsOver(v.validUntil)) return sendPage(res, 409, { title: 'This proposal has expired', body: 'Reply to our email and we’ll refresh it.', tone: 'warn', link: home });
    const b = acceptFormSchema.safeParse(req.body ?? {});
    if (!b.success) return sendPage(res, 422, { title: 'Almost there', body: 'Type your full name and tick the box to accept. Use your browser’s Back button to try again.', tone: 'warn' });

    // What we record has to be what they were shown: the Terms may have changed since they opened the page.
    if (b.data.terms !== LEGAL.version) return sendPage(res, 409, { title: 'Our Terms have changed', body: 'We updated them after you opened this page. Open the proposal again to see the new version, then accept it.', tone: 'warn', link: { href: req.originalUrl, label: 'Open the proposal' } });
    const acceptance = { termsVersion: LEGAL.version, name: b.data.typedName, ip: req.ip ?? '', userAgent: String(req.get('user-agent') ?? '').slice(0, 300), at: new Date() };
    if (!(await useHold(v.offer?.holdId, q.id))) return sendPage(res, 409, { title: 'This price isn’t available any more', body: `The ${v.offer?.name ?? 'promo'} was already used on another proposal. Reply to our email and we’ll send you a new one.`, tone: 'warn', link: home });
    // Atomic: only a still-proposed quote with this link can be accepted, so a double submit records once.
    const done = await Quote.findOneAndUpdate(
      { _id: q._id, status: 'proposed', viewTokenHash: q.viewTokenHash },
      { $set: { status: 'accepted', acceptedVersion: v.n, acceptance }, $inc: { __v: 1 } },
      { returnDocument: 'after' },
    );
    if (!done) {
      const now = await Quote.findById(q._id).select('status').lean();
      if (now && !['accepted', 'converted'].includes(now.status)) await releaseHold(q.id); // it was withdrawn at the same moment
    }
    if (!done) return sendPage(res, 200, { title: 'Already accepted', body: 'Thank you. We’ll be in touch with next steps.', link: home });
    // The accepted version becomes the current one (a later unsent draft stays on record, unsent).
    mirror(done, v);
    await done.save();
    await audit(req, 'quote.accept', done.id, `${done.number} version ${v.n} accepted online by ${b.data.typedName}, with Terms version ${LEGAL.version}`, `client:${done.contact?.email ?? 'unknown'}`);
    await notifyStaff({ title: `Proposal ${done.number} accepted`, body: `${b.data.typedName} accepted version ${v.n} (${jmd(v.oneTimeTotal)}).`, url: `/(app)/proposal/${done.id}` });
    await proposalAccepted(done);
    sendPage(res, 200, { title: 'Accepted. Thank you.', body: `You accepted ${proposalTitle(done)} as ${b.data.typedName}. We’ll send the first invoice and next steps shortly.`, link: home });
  } catch (e) { next(e); }
};

export const getProposalPdf: RequestHandler = async (req, res, next) => {
  try {
    const q = await forToken(req.params.token);
    const v = q && shown(q);
    if (!q || !v) return invalidLink(res);
    await sendPdf(res, q, v);
  } catch (e) { next(e); }
};
