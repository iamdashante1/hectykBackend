import type { RequestHandler } from 'express';
import { z } from 'zod';
import { catalog, priceQuote } from '../catalog/index.js';
import { checkFit, quoteTriggers } from '../catalog/recommend.js';
import { dayIsOver } from '../lib/dates.js';
import { HttpError, notFound, unauthorized } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { idParam, isStaff, ownerOf } from '../lib/access.js';
import { Invoice } from '../models/Invoice.js';
import { Quote } from '../models/Quote.js';
import { Retainer } from '../models/Retainer.js';
import { Membership } from '../models/Team.js';
import { DeliveryItem, Project } from '../models/Work.js';
import { formatRef, nextSeq } from '../models/Counter.js';
import { isBannedEmail } from '../services/bans.js';
import { notify } from '../services/notify.js';
import { pushNotification } from '../services/push.js';
import { teamAddress } from '../services/email.js';
import { audit } from '../lib/audit.js';
import { clientQuote } from '../services/agreements.js';
import { known, visibleQuotes } from './agreements.js';
import { notifyStaff } from '../services/push.js';
import { proposalAccepted } from '../services/projectEmails.js';
import { requestSchema } from '../schemas/quotes.js';
import { currentOf, ensureVersions, inThirtyDays, jmd, latestSent, mirror, UPKEEP, versionsOf } from '../services/proposals.js';
import { quoteOwner, recordEngagement, releaseHold, useHold } from '../services/offers.js';
import { homeAccount, keepOwn, savedName } from '../services/orgs.js';
import { refuseStaff } from '../services/staffAccounts.js';

/** Handlers for routes/quotes.ts (wiring, paths and middleware live there). */

export const money = (n: number) => `J$${n.toLocaleString('en-US')}`;

export const summary = (q: { id: string; number: string; oneTimeTotal: number; monthlyTotal: number; currency?: string | null; lines: unknown; estimateKind?: string | null }) =>
  ({ id: q.id, number: q.number, oneTimeTotal: q.oneTimeTotal, monthlyTotal: q.monthlyTotal, currency: q.currency, lines: q.lines, estimateKind: q.estimateKind });

export const NEXT: Record<string, string[]> = { requested: ['proposed', 'declined'], proposed: ['accepted', 'declined', 'expired'], accepted: ['declined'] };

export const getCatalog: RequestHandler = (_req, res) => res.json({ data: catalog });

// Anyone may ask for a quote. The prices are decided here; the browser only names a tier and quantities.
export const postQuotes: RequestHandler = async (req, res, next) => {
  try {
    const b = requestSchema.parse(req.body);
    // A configurator submission (it carries answers) belongs to a signed-in client; the plain add-on request stays open.
    if (b.answers && !req.principal) throw unauthorized();
    if (await isBannedEmail(b.email)) throw new HttpError(403, 'account_banned', 'We can’t take a request from this address. Email us if you think this is a mistake.');
    // A repeated submit (double click, retry) returns the quote already made instead of creating a second one.
    if (b.idempotencyKey) {
      const dup = await Quote.findOne({ idempotencyKey: b.idempotencyKey });
      if (dup) return void res.status(200).json({ data: summary(dup) });
    }
    // Prices changed since the client last saw them: make them look again rather than commit to a number they did not see.
    if (b.catalogVersion !== undefined && b.catalogVersion !== catalog.version)
      throw new HttpError(409, 'catalog_changed', 'Our prices have been updated since you started. Please review your estimate.');
    const fit = b.answers ? checkFit(b.answers, b.tierId) : null;
    if (fit) throw new HttpError(422, fit.code, fit.message);
    if (b.carePlanId && !catalog.carePlans.some((c) => c.id === b.carePlanId)) throw new HttpError(422, 'invalid_care_plan', 'Unknown care plan');
    if (b.carePlanId && b.upkeep === 'client') throw new HttpError(422, 'upkeep_mismatch', 'A care plan is for websites we look after. Choose one or the other.');
    const care = catalog.carePlans.find((c) => c.id === b.carePlanId);
    const upkeep = b.upkeep ?? (care ? 'hectyk' as const : undefined);
    const priced = priceQuote(b.tierId, b.items, { growthModule: b.growthModule, described: !!b.answers });
    const triggers = b.answers ? quoteTriggers(b.answers, priced.tier.id) : [];
    const estimateKind = priced.estimateKind === 'fixed' && triggers.length ? 'from' : priced.estimateKind;
    // Their own request while they are in other organizations too: it stays with them.
    if (req.principal && !isStaff(req) && ownerOf(req) === req.principal.clerkUserId && await Membership.exists({ memberId: req.principal.clerkUserId })) await keepOwn(req.principal.clerkUserId);
    const quote = await Quote.create({
      number: formatRef('Q', await nextSeq('quote')),
      tierId: priced.tier.id, lines: priced.lines, oneTimeTotal: priced.oneTimeTotal, monthlyTotal: priced.monthlyTotal,
      catalogVersion: catalog.version, contact: { name: b.name, email: b.email }, message: b.message,
      // The account's, whoever on its team sent it. Someone on our own team trying the configurator isn't a client.
      ...(req.principal && !isStaff(req) ? { clerkUserId: ownerOf(req), openedBy: req.principal.clerkUserId } : {}),
      estimateKind, answers: b.answers, growthModule: b.growthModule, upkeep, carePlanId: care?.id, included: priced.included, needsQuote: priced.needsQuote, triggers,
      idempotencyKey: b.idempotencyKey,
    });
    if (!isStaff(req)) await recordEngagement(req.principal ? { account: ownerOf(req) } : { email: b.email }, 'quote');
    await notifyStaff({ title: `New quote ${quote.number}`, body: `${b.name} · ${priced.tier.name}`, url: `/(app)/proposal/${quote.id}` });
    const to = teamAddress();
    if (to) {
      const lines = priced.lines.map((l) => `${l.name} × ${l.qty}: ${money(l.lineTotal)}${l.billing === 'monthly' ? ' /month' : ''}`).join('\n');
      const extra = [
        priced.included.length ? `Already included: ${priced.included.map((i) => `${i.name} × ${i.qty}`).join(', ')}` : '',
        [...priced.needsQuote.map((n) => `${n.name} × ${n.qty}: ${n.reason}`), ...triggers.map((t) => t.reason)].length
          ? `Needs scoping:\n${[...priced.needsQuote.map((n) => `${n.name} × ${n.qty}: ${n.reason}`), ...triggers.map((t) => t.reason)].join('\n')}` : '',
        upkeep ? `Maintained afterwards by: ${upkeep === 'client' ? 'their own team' : UPKEEP.hectyk.who}` : '',
        care ? `Asked about care plan: ${care.name} (from ${money(care.fromMonthly)} / month, not in the total)` : '',
        b.answers ? `Answers: ${JSON.stringify(b.answers)}` : '',
      ].filter(Boolean).join('\n');
      await notify({
        to, template: 'inquiry-internal',
        data: { client_full_name: b.name, email: b.email, message: `Quote ${quote.number} (${priced.tier.name}, ${estimateKind === 'fixed' ? 'fixed estimate' : estimateKind === 'custom' ? 'priced after scoping' : 'from'})\n${lines}\nOne-time ${money(priced.oneTimeTotal)}${priced.monthlyTotal ? `, monthly ${money(priced.monthlyTotal)}` : ''}\n${extra}\n\n${b.message ?? ''}`.trim() },
        dedupeKey: `quote-internal-${quote.id}`,
      });
    }
    res.status(201).json({ data: summary(quote) });
  } catch (e) { next(e); }
};

// Clients see quotes tied to their account, never our drafts (services/agreements.ts); staff see all.
export const getQuotes: RequestHandler = async (req, res, next) => {
  try {
    const filter: Record<string, unknown> = isStaff(req) ? (typeof req.query.status === 'string' ? { status: req.query.status } : {}) : visibleQuotes(req);
    const all = await Quote.find(filter).sort({ createdAt: -1 }).limit(100);
    res.json({ data: isStaff(req) ? all : all.filter(known).map((q) => clientQuote(q, req.principal!.orgRole !== 'member')) });
  } catch (e) { next(e); }
};

export const getById: RequestHandler = async (req, res, next) => {
  try {
    const q = await Quote.findOne({ _id: idParam(req), ...(isStaff(req) ? {} : visibleQuotes(req)) });
    if (!q || (!isStaff(req) && !known(q))) throw notFound('Quote');
    res.json({ data: isStaff(req) ? q : clientQuote(q, req.principal!.orgRole !== 'member') });
  } catch (e) { next(e); }
};

export const patchByIdStatus: RequestHandler = async (req, res, next) => {
  try {
    const { status } = z.object({ status: z.enum(['proposed', 'accepted', 'declined', 'expired']) }).parse(req.body);
    const q = await Quote.findById(idParam(req));
    if (!q) throw notFound('Quote');
    if (!(NEXT[q.status] ?? []).includes(status)) throw new HttpError(409, 'invalid_state', `A ${q.status} quote cannot become ${status}`);
    // Sent by hand (on paper, or in our own email): from now on it is what they were offered, so the version is fixed and they can open it.
    if (status === 'proposed') {
      ensureVersions(q);
      const v = q.versions.find((x) => x.n === currentOf(q).n)!;
      if (!v.lines.length) throw new HttpError(422, 'empty_proposal', 'Add at least one line with a price first');
      if (v.validUntil && dayIsOver(v.validUntil)) throw new HttpError(422, 'expired_date', 'The “valid until” date has passed');
      v.sentAt ??= new Date();
      v.validUntil ??= inThirtyDays();
    }
    q.status = status;
    // Accepted by hand (e.g. agreed on a call): it's the version they were sent, or the current one if none was sent.
    if (status === 'accepted') {
      ensureVersions(q);
      const v = latestSent(q) ?? currentOf(q);
      if (!(await useHold(v.offer?.holdId, q.id))) throw new HttpError(409, 'offer_used', 'Their promo was already used on another proposal. Send a version without it.');
      q.acceptedVersion = v.n;
      mirror(q, v);
    }
    try { await q.save(); } catch (e) {
      // Not accepted after all: their promo is free again (unless they accepted online at that moment, which used it on this same proposal).
      if (status === 'accepted' && !(await Quote.exists({ _id: q._id, status: { $in: ['accepted', 'converted'] } }))) await releaseHold(q.id);
      throw e;
    }
    if (status === 'declined') await releaseHold(q.id);
    await pushNotification(quoteOwner(q).account ?? undefined, { title: status === 'proposed' ? `Proposal ${q.number} is ready` : `Proposal ${q.number} is ${status}`, url: '/portal/agreements' }, 'updates');
    if (status === 'accepted') await proposalAccepted(q);
    await audit(req, 'quote.status', q.id, `${q.number} marked ${status}`);
    res.json({ data: q });
  } catch (e) { next(e); }
};

// Accepted quote -> draft invoice + a delivery item per add-on + a project. Runs once: the status flip is the guard.
export const postByIdConvert: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ clerkUserId: z.string().min(1).optional(), projectName: z.string().trim().min(1).max(200), dueDays: z.number().int().min(1).max(120).default(14) }).parse(req.body);
    const id = idParam(req);
    const existing = await Quote.findById(id);
    if (!existing) throw notFound('Quote');
    const person = existing.clerkUserId || existing.clientId || b.clerkUserId;
    if (!person) throw new HttpError(422, 'owner_required', 'This quote is not linked to an account; supply clerkUserId');
    // Older quotes from someone in a client's organization were filed under that person: the work belongs to the organization.
    const owner = await homeAccount(person);
    await refuseStaff({ id: owner });
    const refused = new HttpError(409, 'invalid_state', 'Only an accepted quote that has not been converted can be converted');
    if (existing.status !== 'accepted') throw refused;

    // Invoices hold minor units (x100) so they line up with the payment provider; recurring lines are not invoiced here.
    // The version the client accepted (old quotes without versions: their own lines).
    const v = versionsOf(existing).find((x) => x.n === existing.acceptedVersion) ?? currentOf(existing);
    const contact = existing.contact!, billedTo = (await savedName(owner)) ?? contact.name; // the organization, once it has given itself a name
    const lineItems = invoiceLines(v.lines.filter((l) => l.billing === 'one-time'), v.discount, v.offer?.name ?? 'discount');
    // Nothing one-time to pay (monthly only, or all of it discounted): the project starts without an invoice.
    // Everything that can be refused has been: from here the status is what stops a second conversion.
    const q = await Quote.findOneAndUpdate({ _id: id, status: 'accepted' }, { $set: { status: 'converted', ...(existing.clerkUserId ? { clerkUserId: owner } : {}) }, $inc: { __v: 1 } }, { returnDocument: 'after' });
    if (!q) throw refused;
    const undo: (() => Promise<unknown>)[] = [() => Quote.updateOne({ _id: id }, { $set: { status: 'accepted' }, $unset: { invoiceId: 1, projectId: 1 }, $inc: { __v: 1 } })];
    try {
      const invoice = !lineItems.length ? null : await Invoice.create({
        number: formatRef('HX', await nextSeq('invoice')), clerkUserId: owner, clientName: billedTo, clientEmail: contact.email, currency: q.currency,
        lineItems, total: lineItems.reduce((s, l) => s + l.unitAmount, 0), status: 'draft', dueDate: new Date(Date.now() + b.dueDays * 864e5),
      });
      if (invoice) undo.push(() => invoice.deleteOne());
      const project = await Project.create({ clerkUserId: owner, name: b.projectName, tierId: q.tierId, upkeep: v.upkeep ?? undefined, quoteId: q._id });
      undo.push(() => project.deleteOne(), () => DeliveryItem.deleteMany({ projectId: project._id }));
      const addons = v.lines.filter((l) => l.kind === 'addon');
      await DeliveryItem.insertMany(addons.map((l) => ({ clerkUserId: owner, quoteId: q._id, projectId: project._id, addonId: l.id, name: l.name, qty: l.qty, billing: l.billing })));
      if (invoice) q.invoiceId = invoice._id;
      q.projectId = project._id;
      await q.save();
      // Monthly lines and the care plan become a retainer, paused: billing starts only when staff switch it on.
      const care = v.upkeep === 'client' ? undefined : catalog.carePlans.find((c) => c.id === q.carePlanId); // they asked for a plan, then agreed to look after it themselves
      const monthly = [
        ...v.lines.filter((l) => l.billing === 'monthly').map((l) => ({ description: l.name, quantity: l.qty, unitAmount: l.unitPrice * 100 })),
        ...(care ? [{ description: `${care.name} care plan`, quantity: 1, unitAmount: care.fromMonthly * 100 }] : []),
      ];
      undo.push(() => Retainer.deleteMany({ quoteId: q.id }));
      const retainer = monthly.length
        ? await Retainer.create({ clientId: owner, clientName: billedTo, clientEmail: contact.email, title: `${b.projectName}: monthly`, projectId: project.id, quoteId: q.id, lines: monthly, currency: q.currency, dayOfMonth: Math.min(new Date().getUTCDate(), 28), status: 'paused' })
        : null;
      await audit(req, 'quote.convert', q.id, `${q.number} converted to project "${project.name}" ${invoice ? `and draft ${invoice.number}` : 'with nothing to invoice'}${retainer ? ' (+ paused retainer)' : ''}`);
      res.status(201).json({ data: { quoteId: q.id, invoiceId: invoice?.id ?? null, projectId: project.id, deliveryItems: addons.length, retainerId: retainer?.id ?? null } });
    } catch (e) {
      // Cut off part-way: take back what was made, so it can be converted again.
      for (const step of undo.reverse()) await step().catch((x) => logger.error({ source: 'quote-convert', message: x instanceof Error ? x.message : String(x) }));
      throw e;
    }
  } catch (e) { next(e); }
};

/**
 * One-time proposal lines as invoice lines in minor units. Invoice lines can't be negative, so a discount is taken off the
 * lines in order and each line it touches says so; the total still equals the accepted one-time total.
 */
export function invoiceLines(lines: { name: string; qty: number; lineTotal: number }[], discount: number, label = 'discount') {
  let left = discount;
  const out: { description: string; quantity: number; unitAmount: number }[] = [];
  for (const l of lines) {
    const off = Math.min(left, l.lineTotal);
    left -= off;
    const name = l.qty > 1 ? `${l.name} × ${l.qty}` : l.name;
    if (off > 0 && off === l.lineTotal) continue; // fully covered by the discount: nothing to bill for it
    out.push({ description: off ? `${name} (less ${jmd(off)} ${label})` : name, quantity: 1, unitAmount: (l.lineTotal - off) * 100 });
  }
  return out;
}
