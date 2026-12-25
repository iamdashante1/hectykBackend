import { env } from '../config/env.js';
import { SiteBuild } from '../models/Offer.js';
import { publicOffers } from '../services/offers.js';
import type { Job } from './runner.js';

/**
 * Visitors always see the right promo (the website asks the API). The text built into its pages, which search engines and AI
 * assistants read, needs a new build: this asks Netlify for one when a promo starts, changes, ends or is switched off.
 */
export async function rebuildIfChanged(now: Date, call: typeof fetch = fetch): Promise<string> {
  const print = JSON.stringify((await publicOffers(now)).map((o) => [o.name, o.amount, o.startsAt, o.endsAt, o.holdMonths, o.startsAt <= now]));
  if ((await SiteBuild.findById('offers').lean())?.print === print) return 'nothing changed';
  const r = await call(env.NETLIFY_BUILD_HOOK!, { method: 'POST', body: '{}', signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`Netlify answered ${r.status}`); // never the address: whoever has it can start builds
  await SiteBuild.updateOne({ _id: 'offers' }, { $set: { print } }, { upsert: true });
  return 'asked Netlify for a new build';
}
export const siteRebuild: Job = { name: 'site-rebuild', everyMs: 5 * 60_000, disabled: () => (env.NETLIFY_BUILD_HOOK ? null : 'NETLIFY_BUILD_HOOK is not set'), run: (now) => rebuildIfChanged(now) };
