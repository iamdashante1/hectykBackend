import type { RequestHandler } from 'express';
import { z } from 'zod';
import { audit } from '../lib/audit.js';
import { notFound } from '../lib/errors.js';
import { FLAG_KEYS, FLAGS, flagOn, isFlagKey, listFlags, setFlag } from '../services/flags.js';
import { me } from './admin.js';

const body = z.object({ on: z.boolean(), message: z.string().trim().max(200).optional() }).strict();

/** Public: only what is on or off, so the website can hide what would be refused. Never who changed it or why. */
export const getPublicFlags: RequestHandler = async (_req, res, next) => {
  try {
    const shown = FLAG_KEYS.filter((k) => FLAGS[k].group !== 'Automatic');
    const on = await Promise.all(shown.map(flagOn));
    res.set('Cache-Control', 'no-store').json({ data: Object.fromEntries(shown.map((k, i) => [k, on[i]])) });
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
    const flag = await setFlag(key, on, message, me(req));
    await audit(req, 'flag.update', key, was === on ? `${flag.label}: message changed` : `${flag.label} switched ${on ? 'on' : 'off'}`);
    res.json({ data: flag });
  } catch (e) { next(e); }
};
