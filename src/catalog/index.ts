import { HttpError } from '../lib/errors.js';
import raw from './catalog.json' with { type: 'json' };

export interface Tier { id: string; name: string; price: number | null; pages: number | null; /** What the name means, beside it. */ plain: string; blurb: string }
/** Recurring after-launch support. Shown to clients and recorded on a quote, but never added to an estimate total. */
export interface CarePlan { id: string; name: string; desc: string; includes: string[]; fromMonthly: number }
export type Availability = 'paid' | 'quote' | 'unavailable';
export interface Limit { max: number; over: 'upgrade' | 'quote' }
export interface Addon {
  id: string; name: string; desc: string; icon: string;
  price: number; unit: string; billing: 'one-time' | 'monthly'; maxQty: number; requires?: string[];
  /** Per tier: how many are already in the price. When present, `qty` in a request is the TOTAL wanted and only the excess is charged. */
  allowance?: Record<string, number>;
  /** Per tier: the most that tier can buy, and what happens beyond it. */
  limits?: Record<string, Limit>;
  /** Per tier: 'paid' (default), 'quote' (needs scoping) or 'unavailable' (needs a higher tier). */
  avail?: Record<string, Availability>;
  /** Other add-ons this one already contains, per unit bought. */
  includes?: Record<string, number>;
  /** Free when the tier and Momentum module match. */
  includedWhen?: { tier: string; module: string };
  /** More than this quantity is quote-only. */
  quoteAbove?: number;
  /** Shown to the client when this option is unavailable or needs a quote. */
  reason?: string;
}
/** A stage of paying for a project. The website and the Terms state the same percentages. */
export interface PaymentStage { id: string; name: string; when: string; percent: number }
/** Terms, section 3: the smallest project that earns a free month (whole JMD, before a discount), how long an introduction lasts, the days of
 * Care for someone without a plan, and how long we wait for a plan that is agreed but hasn't started. */
export interface ReferralRules { minimum: number; months: number; careDays: number; planWaitDays: number }
export const catalog = raw as { version: number; referrals: ReferralRules; currency: 'JMD'; payments: PaymentStage[]; tiers: Tier[]; growthModules: { id: string; name: string }[]; carePlans: CarePlan[]; addons: Addon[] };

/** A project's price in the payments it is made in. Whole dollars; the last takes the rounding, so they always add up to the price. */
export function paymentStages(total: number): (PaymentStage & { amount: number })[] {
  let left = total;
  return catalog.payments.map((p, i, all) => {
    const amount = i === all.length - 1 ? left : Math.round((total * p.percent) / 100);
    left -= amount;
    return { ...p, amount };
  }).filter((p) => p.amount > 0);
}

const TIER_ORDER = ['lite', 'starter', 'growth', 'signature'];
const nextTier = (id: string) => TIER_ORDER[TIER_ORDER.indexOf(id) + 1];
/** The next tier up that can actually take this add-on (Essential skips Pure for add-ons Pure cannot take either). */
const nextAvailable = (id: string, a: Addon) => { let n = nextTier(id); while (n && a.avail?.[n] === 'unavailable') n = nextTier(n); return n; };

export interface QuoteLine {
  kind: 'tier' | 'addon'; id: string; name: string; unit: string; billing: 'one-time' | 'monthly';
  unitPrice: number; qty: number; lineTotal: number;
}
export interface Issue { code: 'unknown_addon' | 'duplicate_addon' | 'invalid_quantity' | 'unavailable' | 'tier_limit' | 'tier_too_small' | 'missing_dependency' | 'empty_quote'; id?: string; message: string; suggestTier?: string }
export interface Evaluation {
  tier: Tier; lines: QuoteLine[];
  /** What the tier (or a bundle) already covers, so it is never charged. */
  included: { id: string; name: string; qty: number }[];
  /** Selections that cannot be priced online and need scoping. */
  needsQuote: { id: string; name: string; qty: number; reason: string }[];
  /** Selections that are not allowed as asked. Priced output excludes them. */
  issues: Issue[];
  oneTimeTotal: number; monthlyTotal: number;
  /** fixed = every line priced; from = something needs scoping so the total is a minimum; custom = no fixed price. */
  estimateKind: 'fixed' | 'from' | 'custom';
}
export type PricedQuote = Evaluation;
export interface PriceContext { growthModule?: string; /** A custom project described in words: having nothing to price yet is fine. */ described?: boolean }

/**
 * The only place a quote total is computed. The browser may show a preview, but whatever it sends is reduced to
 * ids and quantities and priced here from the catalogue, so a client cannot choose its own prices.
 * Whole JMD, integers only. Never throws for a bad selection: it reports it in `issues` so the UI can guide the client.
 */
export function evaluate(tierId: string, items: { id: string; qty: number }[], ctx: PriceContext = {}): Evaluation {
  const tier = catalog.tiers.find((t) => t.id === tierId);
  if (!tier) throw new HttpError(422, 'invalid_tier', 'Unknown package');
  const seen = new Set<string>();
  const lines: QuoteLine[] = [];
  const included: Evaluation['included'] = [];
  const needsQuote: Evaluation['needsQuote'] = [];
  const issues: Issue[] = [];
  if (tier.price !== null)
    lines.push({ kind: 'tier', id: tier.id, name: tier.name, unit: 'project', billing: 'one-time', unitPrice: tier.price, qty: 1, lineTotal: tier.price });

  // First pass: validate each selection and settle its quantity.
  type Pick = { a: Addon; qty: number };
  const picks: Pick[] = [];
  for (const it of items) {
    const a = catalog.addons.find((x) => x.id === it.id);
    if (!a) { issues.push({ code: 'unknown_addon', id: it.id, message: `Unknown add-on: ${it.id}` }); continue; }
    if (seen.has(a.id)) { issues.push({ code: 'duplicate_addon', id: a.id, message: `Add-on listed twice: ${a.id}` }); continue; }
    seen.add(a.id);
    if (!Number.isInteger(it.qty) || it.qty < 1 || it.qty > a.maxQty) { issues.push({ code: 'invalid_quantity', id: a.id, message: `${a.name}: quantity must be between 1 and ${a.maxQty}` }); continue; }
    let qty = it.qty;
    // 'custom' is priced at list as an indication only; the three tiers carry the rules.
    const avail = tier.id === 'custom' ? 'paid' : a.avail?.[tier.id] ?? 'paid';
    if (avail === 'unavailable') {
      issues.push({ code: 'unavailable', id: a.id, message: a.reason ?? `${a.name} is not available on ${tier.name}.`, suggestTier: nextAvailable(tier.id, a) });
      continue;
    }
    if (avail === 'quote') { needsQuote.push({ id: a.id, name: a.name, qty, reason: a.reason ?? `${a.name} is scoped for your project.` }); continue; }
    if (a.quoteAbove !== undefined && qty > a.quoteAbove) { needsQuote.push({ id: a.id, name: a.name, qty, reason: a.reason ?? `${a.name} at this size is scoped for your project.` }); continue; }
    const lim = tier.id === 'custom' ? undefined : a.limits?.[tier.id];
    if (lim && qty > lim.max) {
      if (lim.over === 'upgrade') {
        issues.push({ code: 'tier_limit', id: a.id, message: lim.max === 0 ? `${a.name} is not part of ${tier.name}. Choose a bigger package to add it.` : `${tier.name} includes up to ${lim.max} for ${a.name.toLowerCase()}. For more, choose a higher tier.`, suggestTier: nextTier(tier.id) });
        continue;
      }
      needsQuote.push({ id: a.id, name: a.name, qty: qty - lim.max, reason: a.reason ?? `Beyond ${lim.max} is scoped for your project.` });
      qty = lim.max;
    }
    picks.push({ a, qty });
  }

  // Bundles: what a selected bundle already contains is deducted from the matching item, never charged twice.
  const bundled: Record<string, number> = {};
  for (const p of picks) for (const [id, n] of Object.entries(p.a.includes ?? {})) bundled[id] = (bundled[id] ?? 0) + n * p.qty;

  for (const { a, qty } of picks) {
    let free = tier.id === 'custom' ? 0 : a.allowance?.[tier.id] ?? 0;
    if (a.includedWhen && a.includedWhen.tier === tier.id && a.includedWhen.module === ctx.growthModule) free = qty;
    free += bundled[a.id] ?? 0;
    const coveredQty = Math.min(qty, free);
    const charge = qty - coveredQty;
    if (coveredQty > 0) included.push({ id: a.id, name: a.name, qty: coveredQty });
    if (charge > 0) lines.push({ kind: 'addon', id: a.id, name: a.name, unit: a.unit, billing: a.billing, unitPrice: a.price, qty: charge, lineTotal: a.price * charge });
  }

  // Dependencies: an add-on that builds on another must come with it.
  for (const p of picks) for (const r of p.a.requires ?? []) if (!picks.some((x) => x.a.id === r))
    issues.push({ code: 'missing_dependency', id: p.a.id, message: `${p.a.name} requires ${catalog.addons.find((x) => x.id === r)?.name ?? r}` });

  if (!lines.length && !needsQuote.length && !issues.length && !(ctx.described && tier.id === 'custom')) issues.push({ code: 'empty_quote', message: 'Choose a package with a price, or at least one add-on' });
  const sum = (b: string) => lines.filter((l) => l.billing === b).reduce((s, l) => s + l.lineTotal, 0);
  const estimateKind = tier.id === 'custom' ? 'custom' : needsQuote.length ? 'from' : 'fixed';
  return { tier, lines, included, needsQuote, issues, oneTimeTotal: sum('one-time'), monthlyTotal: sum('monthly'), estimateKind };
}

/** Strict form used when a quote is stored: any issue is rejected. */
export function priceQuote(tierId: string, items: { id: string; qty: number }[], ctx: PriceContext = {}): PricedQuote {
  const ev = evaluate(tierId, items, ctx);
  if (ev.issues.length) throw new HttpError(422, ev.issues[0].code === 'empty_quote' ? 'empty_quote' : ev.issues[0].code === 'unknown_addon' ? 'invalid_addon' : ev.issues[0].code, ev.issues[0].message);
  return ev;
}
