import type { Response } from 'express';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export type PageField = { name: string; label: string; type: 'text' | 'checkbox'; required?: boolean; maxLength?: number; autocomplete?: string };
export interface PageOptions {
  title: string;
  body: string;
  tone?: 'ok' | 'warn';
  /** Label/value rows (e.g. lines of a proposal). `strong` sets a row in bold, for totals. */
  facts?: { label: string; value: string; strong?: boolean }[];
  /** Small print under the facts. */
  note?: string;
  link?: { href: string; label: string };
  /** A quieter second link, e.g. "Download PDF". */
  secondaryLink?: { href: string; label: string };
  form?: { action: string; label: string; fields?: PageField[] };
}

const BTN = 'background:#F5F5F7;color:#08090B;font:inherit;font-weight:600;border:0;border-radius:999px;padding:14px 24px;cursor:pointer;text-decoration:none;display:inline-block';
const field = (f: PageField) =>
  f.type === 'checkbox'
    ? `<label style="display:flex;gap:10px;align-items:flex-start;text-align:left;color:#D4D4D8;line-height:1.45;margin:0 0 18px"><input type="checkbox" name="${esc(f.name)}" value="yes"${f.required ? ' required' : ''} style="margin-top:3px;width:18px;height:18px;flex:none"><span>${esc(f.label)}</span></label>`
    : `<label style="display:block;text-align:left;margin:0 0 16px"><span style="display:block;color:#A1A1AA;font-size:14px;margin-bottom:6px">${esc(f.label)}</span><input type="text" name="${esc(f.name)}"${f.required ? ' required' : ''}${f.maxLength ? ` maxlength="${f.maxLength}"` : ''}${f.autocomplete ? ` autocomplete="${esc(f.autocomplete)}"` : ''} style="box-sizing:border-box;width:100%;background:#08090B;color:#F5F5F7;font:inherit;font-size:17px;border:1px solid #3F3F46;border-radius:14px;padding:13px 14px"></label>`;

/**
 * A small branded page for people who land on the API itself: the newsletter unsubscribe link, contract signing and
 * proposal review. No scripts; inline styles only (allowed by helmet's default CSP). Every value is escaped here.
 */
export function sendPage(res: Response, status: number, p: PageOptions) {
  const accent = p.tone === 'warn' ? '#FBBF24' : '#C8F542';
  const facts = p.facts?.length
    ? `<table role="presentation" style="width:100%;border-collapse:collapse;text-align:left;margin:0 0 20px;font-size:15px">${p.facts.map((f) => `<tr><td style="padding:9px 0;border-top:1px solid #26272D;color:${f.strong ? '#F5F5F7' : '#A1A1AA'};${f.strong ? 'font-weight:600;' : ''}">${esc(f.label)}</td><td style="padding:9px 0 9px 12px;border-top:1px solid #26272D;text-align:right;white-space:nowrap;${f.strong ? 'font-weight:600;' : ''}">${esc(f.value)}</td></tr>`).join('')}</table>`
    : '';
  res.status(status).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title)} · Hectyk</title><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#08090B;color:#F5F5F7;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:24px">
<main style="max-width:${facts || p.form?.fields ? 520 : 440}px;width:100%;background:#111216;border-radius:28px;padding:36px 28px;text-align:center">
<div style="font-weight:600;font-size:22px;letter-spacing:-.04em;margin-bottom:28px">hectyk<span style="color:#C8F542">.</span></div>
<div style="width:56px;height:56px;border-radius:20px;background:${accent};margin:0 auto 20px"></div>
<h1 style="font-size:24px;letter-spacing:-.03em;margin:0 0 10px">${esc(p.title)}</h1>
<p style="color:#A1A1AA;line-height:1.5;margin:0 0 24px">${esc(p.body)}</p>
${facts}
${p.note ? `<p style="color:#71717A;font-size:13px;line-height:1.5;margin:0 0 22px">${esc(p.note)}</p>` : ''}
${p.secondaryLink ? `<p style="margin:0 0 22px"><a href="${esc(p.secondaryLink.href)}" style="color:#C8F542;font-weight:600">${esc(p.secondaryLink.label)}</a></p>` : ''}
${p.form ? `<form method="post" action="${esc(p.form.action)}" style="margin:0">${(p.form.fields ?? []).map(field).join('')}<button type="submit" style="${BTN}">${esc(p.form.label)}</button></form>` : ''}
${p.link ? `<a href="${esc(p.link.href)}" style="${BTN}">${esc(p.link.label)}</a>` : ''}
</main></body></html>`);
}
