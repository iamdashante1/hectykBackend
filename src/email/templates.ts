import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { applyOverride } from './overrides.js';

/**
 * Server-side renderer for the Hectyk email system. The templates and renderer are the design project's
 * `emails.js` (kept verbatim in /email-templates); it is a pure string builder (tables + inline CSS), so it runs
 * unchanged in Node. This module adds what production needs on top: real data instead of sample data, required
 * variable validation, URL checks, header-injection protection, and dropping rows for empty optional values.
 */
type Row = [string, unknown];
interface Template {
  id: string; n: string; phase: string; subject: string; pre: string; req: string[]; opt: string[]; footer: string;
  blocks: unknown[][];
}
interface HX {
  templates: Template[];
  render(t: Template, o: { mode: 'sample' | 'vars' }): string;
  plain(t: Template): string;
  sample: Record<string, string>;
}

const source = readFileSync(fileURLToPath(new URL('../../email-templates/emails.js', import.meta.url)), 'utf8');
const holder: { HX?: HX } = {};
new Function('window', source)(holder);
const HX = holder.HX as HX;
const BASE_SAMPLE = { ...HX.sample };

export class EmailDataError extends Error {}

export const templateIds = () => HX.templates.filter((t) => t.phase !== 'System' && t.phase !== 'Not used').map((t) => t.id);
export const getTemplate = (id: string) => HX.templates.find((t) => t.id === id);
export const requiredVariables = (id: string) => { const t = getTemplate(id); return t ? applyOverride(id, t).req : []; };

const PLACEHOLDER = /\{\{(\w+)\}\}/g;
const LS = String.fromCharCode(0x2028, 0x2029);
const oneLine = (s: string) => s.replace(new RegExp(`[\r\n${LS}]+`, "g"), " ").trim();

function validate(t: Template, data: Record<string, string>, allowHttp: boolean) {
  for (const k of t.req) if (!data[k]?.trim()) throw new EmailDataError(`template "${t.id}" requires "${k}"`);
  for (const [k, v] of Object.entries(data)) {
    if (typeof v !== 'string') throw new EmailDataError(`"${k}" must be a string`);
    if (v.length > 5000) throw new EmailDataError(`"${k}" is too long`);
    // Links in emails must be http(s): blocks javascript:, data: and friends.
    if (k.endsWith('_url') && v && !(allowHttp ? /^https?:\/\//i : /^https:\/\//i).test(v)) {
      throw new EmailDataError(`"${k}" must be an ${allowHttp ? 'http(s)' : 'https'} URL`);
    }
  }
}

/** Removes "label: {{x}}" rows whose optional value is empty, so nothing renders blank (design rule). */
function dropEmptyRows(t: Template, data: Record<string, string>): Template {
  const keep = ([, v]: Row) => {
    const m = typeof v === 'string' ? /^\{\{(\w+)\}\}$/.exec(v) : null;
    return !m || !!data[m[1]!]?.trim();
  };
  const blocks = t.blocks.map((b) =>
    b[0] === 'panel' || b[0] === 'meeting' ? [b[0], (b[1] as Row[]).filter(keep), ...b.slice(2)] : b,
  ).filter((b) => b[0] !== 'panel' || (b[1] as Row[]).length); // nothing left in it: no empty box
  return { ...t, blocks };
}

export interface RenderedEmail { subject: string; html: string; text: string }

export function renderEmail(
  id: string,
  input: Record<string, string>,
  opts: { defaults?: Record<string, string>; allowHttp?: boolean } = {},
): RenderedEmail {
  const base = getTemplate(id);
  if (!base || base.phase === 'System' || base.phase === 'Not used') throw new EmailDataError(`unknown template "${id}"`);
  const data = { ...opts.defaults, ...input };
  const fixed = applyOverride(id, base, data); // replaces designed sample copy with data-driven blocks (email/overrides.ts)
  validate(fixed, data, opts.allowHttp ?? false);
  const t = dropEmptyRows(fixed, data);

  // The renderer reads one shared SAMPLE object. Swap in the real data for this synchronous render, then restore.
  const sample = HX.sample;
  for (const k of Object.keys(sample)) delete sample[k];
  Object.assign(sample, data);
  try {
    const html = HX.render(t, { mode: 'sample' });
    const fill = (s: string) => s.replace(PLACEHOLDER, (_, k: string) => data[k] ?? data[k.toLowerCase()] ?? '');
    const subject = oneLine(fill(t.subject)).replace(/(\s*[·:|-]\s*)+$/, '');
    const body = HX.plain(t).split('\n').slice(1).join('\n'); // first line is the (upper-cased) subject
    // Drop "Label: {{x}}" lines whose value is empty. A sentence that happens to end in a colon stays.
    const lines = body.split('\n').filter((l) => !/^[^:{\n]{1,40}:.*\{\{/.test(l) || !/^[^:\n]{1,40}: *$/.test(fill(l)));
    const text = (subject + '\n' + fill(lines.join('\n')))
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return { subject, html, text };
  } finally {
    for (const k of Object.keys(sample)) delete sample[k];
    Object.assign(sample, BASE_SAMPLE);
  }
}
