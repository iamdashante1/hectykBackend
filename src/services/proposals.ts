import PDFDocument from 'pdfkit';
import { catalog, evaluate, paymentStages, type QuoteLine } from '../catalog/index.js';
import { day } from '../lib/dates.js';
import { HttpError } from '../lib/errors.js';
import type { QuoteDoc } from '../models/Quote.js';

/**
 * Proposals are quotes with versions. Prices always come from here: catalogue lines are re-priced by `evaluate()`, custom
 * lines are staff-priced, and the discount comes off the one-time total. Whole JMD throughout (invoices convert to cents).
 */
export type CustomLine = { name: string; unitPrice: number; qty: number; billing: 'one-time' | 'monthly' };
export type Upkeep = 'hectyk' | 'client';
/** Who maintains the finished work, and what that means for our materials: Terms 12.7 in short. The portal says the same (Frontend dashboard/lib/upkeep.ts). */
export const UPKEEP: Record<Upkeep, { who: string; words: string }> = {
  hectyk: { who: 'Hectyk', words: 'Hectyk maintains the finished work. You can use our icons, components and other materials in it while we do. If you end our services, you have 60 days to remove or replace them.' },
  client: { who: 'Your team', words: 'Your team maintains the finished work. Once everything is paid, it can keep using our icons, components and other materials in it permanently.' },
};
/** "Deposit $1,500 to begin, design payment $3,000 once you approve the design and final payment $25,500 before launch." Empty when nothing one-time is due. */
export function paidIn(total: number): string {
  const parts = paymentStages(total).map((p, i) => `${i ? p.name.toLowerCase() : p.name} ${jmd(p.amount)} ${p.when}`);
  return parts.length ? `${[parts.slice(0, -1).join(', '), parts.at(-1)].filter(Boolean).join(' and ')}.` : '';
}
export interface VersionInput { tierId: string; items: { id: string; qty: number }[]; customLines: CustomLine[]; discount: number; growthModule?: string }
export type Line = Omit<QuoteLine, 'kind'> & { kind: QuoteLine['kind'] | 'custom' };
export interface Version {
  n: number; tierId: string; items: { id: string; qty: number }[]; customLines: CustomLine[]; lines: Line[]; discount: number;
  oneTimeTotal: number; monthlyTotal: number; catalogVersion: number; notes?: string | null; validUntil?: Date | null; createdBy?: string | null; sentAt?: Date | null; createdAt?: Date | null;
  upkeep?: Upkeep | null;
  offer?: { holdId?: string | null; name?: string | null; until?: Date | null } | null;
}
/** A promo is shown by its name; anything else is a plain discount. */
export const discountLabel = (v: Version) => v.offer?.name || 'Discount';

export function priceVersion(v: VersionInput) {
  const ev = evaluate(v.tierId, v.items, { growthModule: v.growthModule });
  // A proposal made only of custom lines is fine; anything else the catalogue refuses is refused here too.
  const issues = ev.issues.filter((i) => !(i.code === 'empty_quote' && v.customLines.length));
  if (issues.length) throw new HttpError(422, issues[0].code === 'unknown_addon' ? 'invalid_addon' : issues[0].code, issues[0].message);
  const custom: Line[] = v.customLines.map((c, i) => ({ kind: 'custom', id: `custom-${i + 1}`, name: c.name, unit: 'item', billing: c.billing, unitPrice: c.unitPrice, qty: c.qty, lineTotal: c.unitPrice * c.qty }));
  const lines: Line[] = [...ev.lines, ...custom];
  const oneTime = lines.filter((l) => l.billing === 'one-time').reduce((s, l) => s + l.lineTotal, 0);
  if (v.discount > oneTime) throw new HttpError(422, 'discount_too_large', 'The discount is larger than the one-time total');
  return {
    lines, oneTimeTotal: oneTime - v.discount, monthlyTotal: lines.filter((l) => l.billing === 'monthly').reduce((s, l) => s + l.lineTotal, 0),
    needsQuote: ev.needsQuote, included: ev.included, catalogVersion: catalog.version,
  };
}

/**
 * The quote's versions. A quote made before versions existed has none stored: its own lines are version 1 (sent if it
 * had already moved past "requested"). Never mutates the quote.
 */
export function versionsOf(q: QuoteDoc): Version[] {
  if (q.versions?.length) return q.versions.map((v) => (typeof (v as { toObject?: () => unknown }).toObject === 'function' ? (v as unknown as { toObject: () => Version }).toObject() : (v as unknown as Version)));
  const lines = (q.lines ?? []).map((l) => ({ kind: l.kind, id: l.id, name: l.name, unit: l.unit, billing: l.billing, unitPrice: l.unitPrice, qty: l.qty, lineTotal: l.lineTotal })) as Line[];
  // What was asked for: what was charged plus what the tier already covered.
  const qty = new Map<string, number>();
  for (const l of lines) if (l.kind === 'addon') qty.set(l.id, (qty.get(l.id) ?? 0) + l.qty);
  for (const i of q.included ?? []) if (i.id && catalog.addons.some((a) => a.id === i.id)) qty.set(i.id, (qty.get(i.id) ?? 0) + (i.qty ?? 0));
  return [{
    n: 1, tierId: q.tierId, items: [...qty].map(([id, n]) => ({ id, qty: n })), customLines: [], lines, discount: 0,
    oneTimeTotal: q.oneTimeTotal, monthlyTotal: q.monthlyTotal, catalogVersion: q.catalogVersion, upkeep: q.upkeep, notes: null, validUntil: null,
    sentAt: q.status === 'requested' ? null : ((q as unknown as { updatedAt?: Date }).updatedAt ?? null), createdAt: (q as unknown as { createdAt?: Date }).createdAt ?? null,
  }];
}

/** Stores the synthesized version 1 on an old quote, so a new version can be added after it. */
export function ensureVersions(q: QuoteDoc) {
  if (!q.versions?.length) { q.set('versions', versionsOf(q)); q.currentVersion = 1; }
}

export const currentOf = (q: QuoteDoc) => { const vs = versionsOf(q); return vs.find((v) => v.n === (q.currentVersion ?? vs.length)) ?? vs[vs.length - 1]!; };
export const latestSent = (q: QuoteDoc) => versionsOf(q).filter((v) => v.sentAt).sort((a, b) => b.n - a.n)[0];

/** Points the quote's top-level fields at version `v` (what lists and the client portal read). */
export function mirror(q: QuoteDoc, v: Version) {
  q.currentVersion = v.n;
  q.tierId = v.tierId;
  q.set('lines', v.lines);
  q.oneTimeTotal = v.oneTimeTotal;
  q.monthlyTotal = v.monthlyTotal;
  q.catalogVersion = v.catalogVersion;
  q.upkeep = v.upkeep ?? undefined;
}

/** How long an offer stands when nobody picked a date. */
export const inThirtyDays = () => new Date(Date.now() + 30 * 864e5);

export const jmd = (n: number) => `$${n.toLocaleString('en-US')}`;
export const proposalTitle = (q: QuoteDoc) => q.title || `${catalog.tiers.find((t) => t.id === q.tierId)?.name ?? 'Website'} for ${q.contact?.name ?? 'you'}`;

/** The proposal as a PDF (made on request, never stored). Helvetica only, so no font files ship with the server. */
export function renderProposalPdf(q: QuoteDoc, v: Version): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 56, info: { Title: `${q.number} v${v.n}`, Author: 'Hectyk' } });
    const out: Buffer[] = [];
    doc.on('data', (c: Buffer) => out.push(c));
    doc.on('end', () => resolve(Buffer.concat(out)));
    doc.on('error', reject);
    const ink = '#08090B', muted = '#52525B', line = '#E4E4E7';
    const L = 56, R = doc.page.width - 56, W = R - L;

    doc.fillColor(ink).font('Helvetica-Bold').fontSize(22).text('hectyk.', L, 56);
    doc.font('Helvetica').fontSize(10).fillColor(muted).text(`Proposal ${q.number} · version ${v.n}`, L, 62, { width: W, align: 'right' });
    doc.moveDown(2.2);
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(18).text(proposalTitle(q), L);
    doc.moveDown(0.3);
    doc.font('Helvetica').fontSize(11).fillColor(muted).text(`Prepared for ${q.contact?.name ?? ''}${q.contact?.email ? ` (${q.contact.email})` : ''}`);
    doc.text(`Date ${day(v.sentAt ?? v.createdAt ?? new Date())}${v.validUntil ? ` · Valid until ${day(v.validUntil)}` : ''}`);
    doc.moveDown(1.5);

    const row = (a: string, b: string, c: string, opts: { bold?: boolean; color?: string } = {}) => {
      const y = doc.y;
      doc.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(11).fillColor(opts.color ?? ink);
      doc.text(a, L, y, { width: W * 0.58 });
      const h = doc.y - y;
      doc.text(b, L + W * 0.6, y, { width: W * 0.17, align: 'right' });
      doc.text(c, L + W * 0.78, y, { width: W * 0.22, align: 'right' });
      doc.y = y + Math.max(h, 14) + 6;
      doc.moveTo(L, doc.y - 3).lineTo(R, doc.y - 3).strokeColor(line).lineWidth(0.5).stroke();
    };
    row('Item', 'Qty', 'Amount (JMD)', { bold: true, color: muted });
    for (const l of v.lines) row(`${l.name}${l.billing === 'monthly' ? ' (monthly)' : ''}`, String(l.qty), `${jmd(l.lineTotal)}${l.billing === 'monthly' ? ' /mo' : ''}`);
    if (v.discount) row(discountLabel(v), '', `-${jmd(v.discount)}`);
    doc.moveDown(0.4);
    row('One-time total', '', jmd(v.oneTimeTotal), { bold: true });
    if (v.monthlyTotal) row('Monthly', '', `${jmd(v.monthlyTotal)} /mo`, { bold: true });

    if (v.oneTimeTotal) {
      doc.moveDown(1).font('Helvetica-Bold').fontSize(11).fillColor(ink).text('How you pay', L);
      doc.font('Helvetica').fillColor(ink).text(paidIn(v.oneTimeTotal), { width: W });
    }
    if (q.needsQuote?.length && v.n === (q.currentVersion ?? 1)) {
      doc.moveDown(1).font('Helvetica-Bold').fontSize(11).fillColor(ink).text('Still to scope', L);
      doc.font('Helvetica').fillColor(muted);
      for (const nq of q.needsQuote) doc.text(`• ${nq.name}: ${nq.reason}`, { width: W });
    }
    if (v.upkeep) {
      doc.moveDown(1).font('Helvetica-Bold').fontSize(11).fillColor(ink).text('After launch', L);
      doc.font('Helvetica').fillColor(ink).text(UPKEEP[v.upkeep].words, { width: W });
    }
    if (v.notes) {
      doc.moveDown(1).font('Helvetica-Bold').fontSize(11).fillColor(ink).text('Notes', L);
      doc.font('Helvetica').fillColor(ink).text(v.notes, { width: W });
    }
    doc.moveDown(2).font('Helvetica').fontSize(9).fillColor(muted).text('Prices are in Jamaican dollars. Payments are by bank transfer, using the invoice number as the reference. Nothing starts until you accept this proposal.', L, doc.y, { width: W });
    doc.end();
  });
}
