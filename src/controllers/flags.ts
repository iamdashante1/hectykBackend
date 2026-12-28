import type { RequestHandler } from 'express';
import { z } from 'zod';
import { audit } from '../lib/audit.js';
import { HttpError, notFound } from '../lib/errors.js';
import { FLAG_KEYS, FLAGS, flagOn, isFlagKey, listFlags, setFlag } from '../services/flags.js';
import { referralTermsInForce } from '../services/legal.js';
import { me } from './admin.js';

const body = z.object({ on: z.boolean(), message: z.string().trim().max(200).optional() }).strict();

/** Public: only what is on or off, and what to say instead, so the website can hide what would be refused. Never who changed it. */
export const getPublicFlags: RequestHandler = async (_req, res, next) => {
  try {
    const shown = FLAG_KEYS.filter((k) => FLAGS[k].group !== 'Automatic');
    const all = (await listFlags()).filter((f) => (shown as string[]).includes(f.key));
    // `messages`: what a refused request would say, for the ones that are off.
    res.set('Cache-Control', 'no-store').json({
      data: Object.fromEntries(all.map((f) => [f.key, f.on])),
      meta: { messages: Object.fromEntries(all.filter((f) => !f.on).map((f) => [f.key, f.message || f.defaultMessage || ''])) },
    });
  } catch (e) { next(e); }
};

export const getFlags: RequestHandler = async (_req, res, next) => {
  try { res.json({ data: await listFlags() }); } catch (e) { next(e); }
};

export const patchFlag: RequestHandler = async (req, res, next) => {
  try {
    const key = String(req.params.key);
    if (!isFlagKey(key)) throw notFound('Flag');
    const { on, message } = body.parse(req.body);
    const was = await flagOn(key);
    if (key === 'referrals' && on && !was && !referralTermsInForce()) throw new HttpError(409, 'terms_first', 'Referrals can be switched on once the Terms that explain them are in force.');
    const flag = await setFlag(key, on, message, me(req));
    await audit(req, 'flag.update', key, was === on ? `${flag.label}: message changed` : `${flag.label} switched ${on ? 'on' : 'off'}`);
    res.json({ data: flag });
  } catch (e) { next(e); }
};
