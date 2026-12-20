import { describe, expect, it, vi } from 'vitest';

// The catalogue imports the app's error module, which validates the environment on load.
vi.hoisted(() => { process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/hectyk-test'; });

import { evaluate, priceQuote } from './index.js';
import { checkFit, recommend, tierFloor } from './recommend.js';
import { answersSchema } from '../schemas/configurator.js';

const answers = (o: object) => answersSchema.parse(o);

describe('allowances: never charge for what the tier includes', () => {
  it('charges only the forms above the allowance (total wanted)', () => {
    expect(evaluate('starter', [{ id: 'form', qty: 1 }]).oneTimeTotal).toBe(30000);
    expect(evaluate('starter', [{ id: 'form', qty: 3 }]).oneTimeTotal).toBe(30000 + 2 * 1500);
    expect(evaluate('growth', [{ id: 'form', qty: 3 }]).oneTimeTotal).toBe(55000);
    expect(evaluate('growth', [{ id: 'form', qty: 3 }]).included).toEqual([{ id: 'form', name: 'Additional form', qty: 3 }]);
  });
  it.each([['revision', 'starter', 2], ['revision', 'growth', 3], ['training', 'signature', 3], ['integration', 'growth', 2]])(
    '%s on %s: up to %i is free', (id, tier, n) => {
      const base = evaluate(tier, []).oneTimeTotal;
      expect(evaluate(tier, [{ id, qty: n }]).oneTimeTotal).toBe(base);
      expect(evaluate(tier, [{ id, qty: n + 1 }]).oneTimeTotal).toBeGreaterThan(base);
    });
  it('includes the booking embed on Momentum only when bookings is the chosen module', () => {
    expect(evaluate('growth', [{ id: 'booking', qty: 1 }], { growthModule: 'bookings' }).oneTimeTotal).toBe(55000);
    expect(evaluate('growth', [{ id: 'booking', qty: 1 }], { growthModule: 'forms' }).oneTimeTotal).toBe(58500);
    expect(evaluate('starter', [{ id: 'booking', qty: 1 }], { growthModule: 'bookings' }).oneTimeTotal).toBe(33500);
  });
  it('deducts the team session Handover Plus already contains', () => {
    const ev = evaluate('starter', [{ id: 'handover-plus', qty: 1 }, { id: 'team-training', qty: 2 }]);
    expect(ev.oneTimeTotal).toBe(30000 + 5000 + 4500);
    expect(ev.included).toContainEqual({ id: 'team-training', name: 'Additional team training', qty: 1 });
  });
});

describe('availability, limits and quotes', () => {
  it('refuses multilingual on Pure and points at the next tier', () => {
    const ev = evaluate('starter', [{ id: 'multilingual-setup', qty: 1 }]);
    expect(ev.issues[0]).toMatchObject({ code: 'unavailable', suggestTier: 'growth' });
    expect(() => priceQuote('starter', [{ id: 'multilingual-setup', qty: 1 }])).toThrow();
  });
  it('caps extra pages: +2 on Pure, +6 on Momentum, quote on Signature', () => {
    expect(evaluate('starter', [{ id: 'page', qty: 3 }]).issues[0]).toMatchObject({ code: 'tier_limit', suggestTier: 'growth' });
    expect(evaluate('growth', [{ id: 'page', qty: 6 }]).issues).toEqual([]);
    expect(evaluate('growth', [{ id: 'page', qty: 7 }]).issues[0].code).toBe('tier_limit');
    const sig = evaluate('signature', [{ id: 'page', qty: 4 }]);
    expect(sig.needsQuote).toHaveLength(1);
    expect(sig.estimateKind).toBe('from');
    expect(sig.oneTimeTotal).toBe(130000);
  });
  it('prices integrations to the limit and quotes the rest on Signature', () => {
    const ev = evaluate('signature', [{ id: 'integration', qty: 7 }]);
    expect(ev.oneTimeTotal).toBe(130000);
    expect(ev.needsQuote[0].qty).toBe(2);
  });
  it('sends migration of 30+ pages to a quote and signature booking to a quote', () => {
    expect(evaluate('growth', [{ id: 'content-entry', qty: 30 }]).needsQuote).toHaveLength(1);
    expect(evaluate('signature', [{ id: 'booking', qty: 1 }]).needsQuote).toHaveLength(1);
  });
  it('keeps recurring costs separate from one-time costs', () => {
    const ev = evaluate('growth', [{ id: 'multilingual-setup', qty: 1 }, { id: 'multilingual-upkeep', qty: 2 }]);
    expect(ev.monthlyTotal).toBe(2000);
    expect(ev.oneTimeTotal).toBe(55000 + 5000);
  });
  it('requires dependencies even when the base add-on is free', () => {
    expect(evaluate('growth', [{ id: 'translated-page', qty: 3 }]).issues[0].code).toBe('missing_dependency');
  });
});

describe('Essential (the entry tier)', () => {
  it('prices at 15,000 with one revision, form and training session included', () => {
    expect(evaluate('lite', []).oneTimeTotal).toBe(15000);
    expect(evaluate('lite', [{ id: 'revision', qty: 1 }, { id: 'form', qty: 1 }, { id: 'training', qty: 1 }]).oneTimeTotal).toBe(15000);
    expect(evaluate('lite', [{ id: 'revision', qty: 2 }]).oneTimeTotal).toBe(16500);
  });
  it('takes one extra page, no integrations, and points multilingual at Momentum', () => {
    expect(evaluate('lite', [{ id: 'page', qty: 1 }]).oneTimeTotal).toBe(16500);
    expect(evaluate('lite', [{ id: 'page', qty: 2 }]).issues[0]).toMatchObject({ code: 'tier_limit', suggestTier: 'starter' });
    expect(evaluate('lite', [{ id: 'integration', qty: 1 }]).issues[0].code).toBe('tier_limit');
    expect(evaluate('lite', [{ id: 'multilingual-setup', qty: 1 }]).issues[0]).toMatchObject({ code: 'unavailable', suggestTier: 'growth' });
  });
  it('is the floor for a tiny site and no more', () => {
    expect(tierFloor(answers({ pages: 3 })).tierId).toBe('lite');
    expect(tierFloor(answers({ pages: 4 })).tierId).toBe('lite');
    expect(tierFloor(answers({ pages: 3, integrations: 1 })).tierId).toBe('starter');
  });
});

describe('recommendation', () => {
  it('fits a small site to Pure and a bigger one to Momentum', () => {
    expect(tierFloor(answers({ pages: 5 })).tierId).toBe('starter');
    expect(tierFloor(answers({ pages: 10 })).tierId).toBe('growth');
    expect(tierFloor(answers({ pages: 5, languages: 2 })).tierId).toBe('growth');
  });
  it('sends accounts, payments and AI to Signature, and very large or multi-site work to Custom', () => {
    expect(tierFloor(answers({ pages: 5, payments: true })).tierId).toBe('signature');
    expect(tierFloor(answers({ pages: 40 })).tierId).toBe('custom');
    expect(tierFloor(answers({ multiSite: true })).tierId).toBe('custom');
  });
  it('rejects a tier that is too small for the stated needs', () => {
    expect(checkFit(answers({ accounts: true }), 'starter')?.code).toBe('tier_too_small');
    expect(checkFit(answers({ accounts: true }), 'signature')).toBeNull();
  });
  it('starts from priced selections that pass the rules', () => {
    const r = recommend(answers({ pages: 8, forms: 2, booking: 'embed', content: 'none', budget: 'under-40k' }));
    expect(r.tierId).toBe('starter');
    expect(evaluate(r.tierId, r.items, { growthModule: r.growthModule }).issues).toEqual([]);
    expect(r.notes.length).toBe(1); // over the stated budget
  });
  it('marks scope that needs a conversation as "from"', () => {
    expect(recommend(answers({ complexForms: true })).estimate.estimateKind).toBe('from');
    expect(recommend(answers({ payments: true })).estimate.estimateKind).toBe('from');
  });
});
