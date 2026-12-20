import type { RequestHandler } from 'express';
import { z } from 'zod';
import { catalog, evaluate } from '../catalog/index.js';
import { checkFit, quoteTriggers, recommend } from '../catalog/recommend.js';
import { answersSchema, itemsSchema } from '../schemas/configurator.js';

/** Handlers for routes/configurator.ts (wiring, paths and middleware live there). */

// Nothing here stores anything: both endpoints are pure functions of the catalogue and the request.
export const postRecommend: RequestHandler = (req, res, next) => {
  try {
    const { answers } = z.object({ answers: answersSchema }).parse(req.body);
    res.json({ data: { ...recommend(answers), catalogVersion: catalog.version } });
  } catch (e) { next(e); }
};

// Live preview. Bad selections come back as `issues` with a suggested fix instead of an error, so the page can guide the client.
export const postPrice: RequestHandler = (req, res, next) => {
  try {
    const b = z.object({ tierId: z.string().min(1).max(40), items: itemsSchema, growthModule: z.string().max(20).optional(), answers: answersSchema.optional() }).parse(req.body);
    const ev = evaluate(b.tierId, b.items, { growthModule: b.growthModule });
    const fit = b.answers ? checkFit(b.answers, b.tierId) : null;
    if (fit) ev.issues.push(fit);
    const triggers = b.answers ? quoteTriggers(b.answers, b.tierId) : [];
    if (triggers.length && ev.estimateKind === 'fixed') ev.estimateKind = 'from';
    res.json({ data: { ...ev, triggers, catalogVersion: catalog.version, currency: catalog.currency } });
  } catch (e) { next(e); }
};
