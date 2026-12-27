import type { Answers } from '../schemas/configurator.js';
import { catalog, evaluate, type Issue } from './index.js';

const ORDER = ['lite', 'starter', 'growth', 'signature', 'custom'];
const BUDGET_MAX: Record<string, number> = { 'under-40k': 40_000, '40-80k': 80_000, '80-150k': 150_000, '150k-plus': Infinity };

export interface Trigger { id: string; reason: string }
export interface Recommendation {
  tierId: string; reasons: string[]; alternative?: { tierId: string; why: string };
  triggers: Trigger[]; growthModule: string; items: { id: string; qty: number }[];
  estimate: { oneTimeTotal: number; monthlyTotal: number; estimateKind: string };
  notes: string[];
}

/** The smallest tier that can honestly deliver the stated needs, with the reasons. */
export function tierFloor(a: Answers): { tierId: string; reasons: string[] } {
  const reasons: string[] = [];
  let tier = 0;
  const need = (t: string, why: string) => { const i = ORDER.indexOf(t); if (i > tier) tier = i; if (i >= tier) reasons.push(why); };
  const pagesOf = (id: string) => catalog.tiers.find((t) => t.id === id)!.pages!;
  const lite = pagesOf('lite'), starter = pagesOf('starter'), growth = pagesOf('growth');
  const pageCap = { lite: lite + 1, starter: starter + 2, growth: growth + 6 };
  // Essential is for the smallest sites: a few pages, nothing connected, no extra languages.
  if (a.pages > pageCap.lite) need('starter', `${a.pages} pages is more than Essential can take (${lite} included, up to 1 more).`);
  if (a.integrations > 0) need('starter', 'Connecting another service needs Pure or above.');
  if (a.languages > 1) need('growth', 'More than one language needs the Momentum package or a bigger one.');
  if (a.pages > pageCap.starter) need('growth', `${a.pages} pages is more than Pure can take (${starter} included, up to 2 more).`);
  if (a.pages > pageCap.growth) need('signature', `${a.pages} pages is more than Momentum can take (${growth} included, up to 6 more).`);
  if (a.pages > 30 || a.multiSite) need('custom', a.multiSite ? 'Several sites are scoped together as a custom project.' : 'A site of this size is scoped as a custom project.');
  if (a.integrations > 1) need('growth', 'More than one integration needs Momentum or above.');
  if (a.integrations > 4) need('signature', 'More than four integrations is Signature-level work.');
  if (a.store) need('growth', 'An online store is a Momentum module, scoped with you.');
  if (a.accounts || a.payments || a.ai) need('signature', 'Accounts, payments and AI features are part of Signature, not add-ons.');
  if (!reasons.length) reasons.push(`Your needs fit within what ${catalog.tiers[tier].name} includes.`);
  return { tierId: ORDER[tier], reasons: [...new Set(reasons)] };
}

/** Things that cannot be priced online, whichever tier is chosen. */
export function quoteTriggers(a: Answers, tierId: string): Trigger[] {
  const t: Trigger[] = [];
  if (a.complexForms) t.push({ id: 'complex-forms', reason: 'Forms with conditional logic, file upload or CRM connections are scoped with you.' });
  if (a.booking === 'custom') t.push({ id: 'custom-booking', reason: 'A custom booking system is scoped with you.' });
  if (a.store) t.push({ id: 'store', reason: 'An online store is scoped with you.' });
  if (a.migrationPages >= 30) t.push({ id: 'migration', reason: 'Migrating 30 or more pages is scoped separately.' });
  if (tierId === 'signature') t.push({ id: 'signature-scope', reason: 'Signature projects are confirmed in a written proposal after a conversation.' });
  if (tierId === 'custom') t.push({ id: 'custom-scope', reason: 'Custom projects are priced after discovery.' });
  return t;
}

/** A tier too small for the stated needs is reported, not silently accepted. */
export function checkFit(a: Answers, tierId: string): Issue | null {
  const floor = tierFloor(a);
  if (ORDER.indexOf(tierId) >= ORDER.indexOf(floor.tierId)) return null;
  const name = catalog.tiers.find((x) => x.id === floor.tierId)!.name;
  return { code: 'tier_too_small', message: `${floor.reasons[floor.reasons.length - 1]} ${name} fits this project.`, suggestTier: floor.tierId };
}

/** Starting selections for a tier, derived from the answers. The client can change all of them. */
export function suggestItems(a: Answers, tierId: string): { items: { id: string; qty: number }[]; growthModule: string } {
  const tier = catalog.tiers.find((x) => x.id === tierId)!;
  const items: { id: string; qty: number }[] = [];
  const add = (id: string, qty: number) => { const m = catalog.addons.find((x) => x.id === id)!.maxQty; if (qty > 0) items.push({ id, qty: Math.min(qty, m) }); };
  if (tier.pages && a.pages > tier.pages) add('page', a.pages - tier.pages);
  if (a.forms > 0) add('form', a.forms);
  if (a.booking === 'embed') add('booking', 1);
  if (a.languages > 1 && tierId !== 'starter') { add('multilingual-setup', 1); add('extra-language', a.languages - 2); }
  if (a.integrations > 0) add('integration', a.integrations);
  if (a.content === 'none') add('copywriting', a.pages);
  if (a.migrationPages > 0) add('content-entry', a.migrationPages);
  if (a.teamTraining) add('team-training', 1);
  if (a.seo === 'advanced') add('advanced-seo', 1);
  if (a.analytics === 'advanced') add('advanced-analytics', 1);
  const growthModule = a.store ? 'store' : a.booking !== 'none' ? 'bookings' : 'forms';
  return { items, growthModule };
}

export function recommend(a: Answers): Recommendation {
  const floor = tierFloor(a);
  const tierId = floor.tierId;
  const { items, growthModule } = suggestItems(a, tierId);
  const triggers = quoteTriggers(a, tierId);
  const ev = evaluate(tierId, items, { growthModule });
  // Anything the rules refuse is dropped from the starting point rather than shown as an error before the client has chosen.
  const bad = new Set(ev.issues.map((i) => i.id));
  const clean = items.filter((i) => !bad.has(i.id));
  const priced = evaluate(tierId, clean, { growthModule });
  const notes: string[] = [];
  const max = a.budget ? BUDGET_MAX[a.budget] : undefined;
  if (max !== undefined && priced.oneTimeTotal > max) notes.push('This estimate is above the budget range you gave. You can remove options, or we can talk about phasing the work.');

  const i = ORDER.indexOf(tierId);
  const alt = i < 3 ? ORDER[i + 1] : undefined;
  const alternative = alt ? { tierId: alt, why: `${catalog.tiers.find((x) => x.id === alt)!.name} gives you room to grow if your needs expand.` } : undefined;
  return {
    tierId, reasons: floor.reasons, alternative, triggers, growthModule, items: clean,
    estimate: { oneTimeTotal: priced.oneTimeTotal, monthlyTotal: priced.monthlyTotal, estimateKind: triggers.length || priced.needsQuote.length ? (tierId === 'custom' ? 'custom' : 'from') : 'fixed' },
    notes,
  };
}
