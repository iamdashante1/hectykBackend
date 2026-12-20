import type { Response } from 'express';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * A small branded page for customers who land on the API itself: the pay link and the card-checkout return, while the
 * client portal is offline. No scripts; inline styles only (allowed by helmet's default CSP).
 */
export function sendPage(res: Response, status: number, p: { title: string; body: string; tone?: 'ok' | 'warn'; link?: { href: string; label: string }; form?: { action: string; label: string } }) {
  const accent = p.tone === 'warn' ? '#FBBF24' : '#C8F542';
  res.status(status).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title)} · Hectyk</title><meta name="robots" content="noindex"></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#08090B;color:#F5F5F7;font-family:system-ui,-apple-system,Segoe UI,sans-serif;padding:24px">
<main style="max-width:440px;width:100%;background:#111216;border-radius:28px;padding:36px 28px;text-align:center">
<div style="font-weight:600;font-size:22px;letter-spacing:-.04em;margin-bottom:28px">hectyk<span style="color:#C8F542">.</span></div>
<div style="width:56px;height:56px;border-radius:20px;background:${accent};margin:0 auto 20px"></div>
<h1 style="font-size:24px;letter-spacing:-.03em;margin:0 0 10px">${esc(p.title)}</h1>
<p style="color:#A1A1AA;line-height:1.5;margin:0 0 24px">${esc(p.body)}</p>
${p.form ? `<form method="post" action="${esc(p.form.action)}" style="margin:0"><button type="submit" style="background:#F5F5F7;color:#08090B;font:inherit;font-weight:600;border:0;border-radius:999px;padding:14px 24px;cursor:pointer">${esc(p.form.label)}</button></form>` : ''}
${p.link ? `<a href="${esc(p.link.href)}" style="display:inline-block;background:#F5F5F7;color:#08090B;text-decoration:none;font-weight:600;border-radius:999px;padding:14px 24px">${esc(p.link.label)}</a>` : ''}
</main></body></html>`);
}
