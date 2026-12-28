import type { Request } from 'express';
import { limitedProjects, ownerOf } from '../lib/access.js';
import { day } from '../lib/dates.js';
import { canSeeInvoices } from '../middleware/auth.js';
import { Agreement, LegalSignOut } from '../models/Agreement.js';
import { Approval } from '../models/Approval.js';
import { Meeting, Notification, SupportRequest } from '../models/Desk.js';
import { FileAsset } from '../models/FileAsset.js';
import { Handover } from '../models/Handover.js';
import { Inquiry } from '../models/Inquiry.js';
import { Invoice, Payment } from '../models/Invoice.js';
import { Quote } from '../models/Quote.js';
import { Membership, Organization } from '../models/Team.js';
import { personOf } from './orgs.js';
import { Referral } from '../models/Referral.js';
import { Testimonial } from '../models/Testimonial.js';
import { CLIENT_SEES, DeliveryItem, Onboarding, Preference, Project } from '../models/Work.js';
import { UPKEEP } from './proposals.js';
import { describeUsers } from './identity.js';
import { newsletterChoice } from './newsletter.js';
import { money } from './notify.js';

/**
 * "Download a copy of your data" (Settings): one page that opens in any browser. It holds what the person can already see in
 * the portal, by the same rules (lib/access.ts and each screen's controller): never staff notes, pitches, draft invoices or
 * unsent proposals. Every field is named here on purpose, so a new one on a model is left out until someone adds it.
 */
type Row = [label: string, value: unknown];
interface Section { title: string; note?: string; items: Row[][] }

const text = (v: unknown): string => (v === undefined || v === null || v === '' ? '' : v instanceof Date ? day(v) : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : Array.isArray(v) ? v.map(text).filter(Boolean).join('\n') : String(v));
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const words = (k: string) => { const s = k.replace(/[_-]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase(); return s.charAt(0).toUpperCase() + s.slice(1); };
const jmd = (n: number) => money(n * 100, 'JMD');

export async function collect(req: Request): Promise<Section[]> {
  const me = req.principal!.clerkUserId, account = ownerOf(req), owner = req.principal!.orgRole !== 'member', billing = canSeeInvoices(req.principal);
  const only = limitedProjects(req);
  const newest = { createdAt: -1 } as const;

  const projects = await Project.find({ clerkUserId: account, ...CLIENT_SEES, purgeStartedAt: null, ...(only ? { _id: { $in: only } } : {}) }).sort(newest).lean();
  const ids = projects.map((p) => String(p._id));
  const nameOf = (id: unknown) => projects.find((p) => String(p._id) === String(id))?.name;
  const [people, onboarding, delivery, approvals, handovers, quotes, invoices, meetings, support, files, review, members, org, enquiries, prefs, newsletter, agreements, signOuts, notes] = await Promise.all([
    describeUsers([me]),
    Onboarding.findOne({ clerkUserId: account }).lean(),
    DeliveryItem.find({ clerkUserId: account, ...(only ? { projectId: { $in: only } } : {}) }).sort(newest).lean(),
    Approval.find({ clerkUserId: account, projectId: { $in: ids }, status: { $nin: ['replaced', 'withdrawn'] } }).sort(newest).lean(),
    Handover.find({ clerkUserId: account, projectId: { $in: ids } }).lean(),
    // Their own requests, and (for people who may see prices) every proposal sent to the account.
    Quote.find(billing ? { $or: [{ clerkUserId: account }, { clientId: account }] } : { clerkUserId: account, openedBy: me }).sort(newest).lean(),
    billing ? Invoice.find({ clerkUserId: account, status: { $ne: 'draft' } }).sort(newest).lean() : [],
    Meeting.find({ clerkUserId: account }).sort(newest).lean(),
    SupportRequest.find({ clerkUserId: account }).sort(newest).lean(),
    FileAsset.find({ clerkUserId: account, ...(only ? { $or: [{ projectId: { $in: only } }, { uploadedBy: me }] } : {}) }).sort(newest).lean(),
    Testimonial.findOne({ clerkUserId: account }).lean(),
    Membership.find({ ownerId: account }).lean(),
    Organization.findOne({ accountId: account }).lean(),
    Inquiry.find({ clerkUserId: me }).sort(newest).lean(),
    Preference.findOne({ clerkUserId: me }).lean(),
    newsletterChoice(me),
    Agreement.find({ clerkUserId: me }).sort({ at: -1 }).lean(),
    LegalSignOut.find({ clerkUserId: me }).sort({ lastAt: -1 }).lean(),
    Notification.find({ clerkUserId: me }).sort(newest).limit(500).lean(),
  ]);
  const introduced = owner ? await Referral.findOne({ account }).lean() : null;
  const payments = invoices.length ? await Payment.find({ invoiceId: { $in: invoices.map((i) => i._id) } }).lean() : [];
  const head = await personOf(account), team = await describeUsers([head, ...members.map((m) => m.memberId)]);
  const profile = people[me];
  const answers = (m: unknown): Row[] => Object.entries((m ?? {}) as Record<string, string>).filter(([, v]) => v).map(([k, v]) => [words(k), v]);

  return [
    { title: 'Your profile', items: [[['Name', profile?.name], ['Email', profile?.email], ['Phone', profile?.phone], ['Job title', profile?.jobTitle], ['Company', profile?.company]]] },
    { title: 'Business details', note: 'Your answers from onboarding and About your business.', items: onboarding ? [[...answers(onboarding.answers), ...answers(onboarding.details), ['Submitted', onboarding.completedAt]]] : [] },
    { title: 'Projects', items: projects.map((p) => [
      ['Project', p.name], ['Status', words(p.status)], ['Added', p.createdAt], ['Milestones', p.milestones.map((m) => `${m.title}${m.done ? ' (done)' : ''}`)],
      ...(p.ask ? ([['You asked to', p.ask.kind], ['Your reason', p.ask.reason], ['Asked on', p.ask.at]] as Row[]) : []),
      ...(p.cancelledAt ? ([['Cancelled', p.cancelledAt], ['Reason', p.cancelReason]] as Row[]) : []),
      ['Maintained by', p.upkeep && UPKEEP[p.upkeep].who],
      ['Website', handovers.find((h) => h.projectId === String(p._id))?.liveUrl],
      ...(p.brief ? ([['What you asked for', p.brief.goal], ['Needs', p.brief.needs], ['Current website', p.brief.site], ['Budget', p.brief.budget], ['Timeline', p.brief.timeline], ['Deadline', p.brief.deadline], ['References', p.brief.refs], ['Maintained afterwards by', p.brief.upkeep]] as Row[]) : []),
    ]) },
    { title: 'Add-ons', items: delivery.map((d) => [['Item', d.name], ['Quantity', d.qty], ['Status', words(d.status)], ['Note', d.note], ['Project', nameOf(d.projectId)]]) },
    { title: 'Designs and websites you were asked to approve', items: approvals.map((a) => [['Title', a.title], ['Project', nameOf(a.projectId)], ['Asked', a.createdAt], ['Answer', words(a.status)], ['By', a.answer?.name], ['On', a.answer?.at], ['Note', a.answer?.note]]) },
    { title: 'Quote requests and proposals', items: quotes.flatMap((q) => {
      const sent = q.versions.filter((v) => v.sentAt).sort((a, b) => b.n - a.n)[0]; // an unsent version is still the team's draft
      if (q.clerkUserId !== account && !sent) return [];
      const priced = sent ?? (q.versions.length ? null : q);
      return [[
        ['Reference', q.number], ['Title', q.title], ['Date', q.createdAt], ['Status', words(!sent && q.status === 'proposed' ? 'requested' : q.status)],
        ...(q.clerkUserId === account ? ([['Contact', [q.contact?.name, q.contact?.email].filter(Boolean).join(', ')], ['Your message', q.message]] as Row[]) : []),
        ...(priced ? ([['Includes', priced.lines.map((l) => `${l.name}${l.qty > 1 ? ` × ${l.qty}` : ''}: ${jmd(l.lineTotal)}`)], ['One-time total', jmd(priced.oneTimeTotal)], ['Monthly total', priced.monthlyTotal ? jmd(priced.monthlyTotal) : ''], ['Valid until', sent?.validUntil]] as Row[]) : []),
        ['Accepted by', q.acceptance?.name], ['Accepted on', q.acceptance?.at], ['Terms version accepted', q.acceptance?.termsVersion],
      ]];
    }) },
    ...(billing ? [{ title: 'Invoices and payments', items: invoices.map((i): Row[] => [
      ['Invoice', i.number], ['Billed to', `${i.clientName}, ${i.clientEmail}`], ['Status', words(i.status)], ['Issued', i.issuedAt], ['Due', i.dueDate],
      ['For', i.lineItems.map((l) => `${l.description}${l.quantity > 1 ? ` × ${l.quantity}` : ''}: ${money(l.quantity * l.unitAmount, i.currency)}`)], ['Total', money(i.total, i.currency)],
      ['Payments', payments.filter((p) => String(p.invoiceId) === String(i._id)).map((p) => `${money(p.amount, p.currency)} on ${day(p.createdAt)}, bank transfer${p.status === 'refunded' ? ', refunded' : ''}`)],
    ]) }] : []),
    { title: 'Meetings', items: meetings.map((m) => [['Meeting', m.title], ['Status', words(m.status)], ['When', m.startsAt], ['How', words(m.kind)], ['Note', m.note], ['Requested', m.createdAt]]) },
    { title: 'Support', items: support.map((s) => [['Request', `${s.ref}: ${s.subject}`], ['Status', words(s.status)], ['Sent', s.createdAt], ['Message', s.message], ['Replies', s.replies.map((r) => `${r.from === 'team' ? 'Hectyk' : r.name || 'You'}, ${day(r.at)}: ${r.message}`)]]) },
    { title: 'Files', note: 'Download the files themselves from Files in your portal.', items: files.map((f) => [['File', f.name], ['Size', `${Math.max(1, Math.round(f.bytes / 1024))} KB`], ['Added', f.createdAt], ['Project', nameOf(f.projectId)]]) },
    { title: 'Your review', items: review ? [[['Stars', review.rating], ['Review', review.quote], ['Shown as', [review.name, review.role, review.company].filter(Boolean).join(', ')], ['Status', words(review.status)]]] : [] },
    { title: 'Organization', note: 'The one that is open in the portal. Open another there to download its records.', items: org ? [[['Name', org.name], ['Industry', org.industry], ['Website', org.website], ['Address', org.address], ...(billing ? ([['Billing contact', [org.billingName, org.billingEmail].filter(Boolean).join(', ')]] as Row[]) : []), ['Departments', org.departments.filter((d) => owner || d.memberIds.includes(me)).map((d) => d.name)]]] : [] },
    { title: 'People in it', items: members.length ? [[['Owner', [team[head]?.name, team[head]?.email].filter(Boolean).join(', ')], ['Members', members.map((m) => [team[m.memberId]?.name, m.email].filter(Boolean).join(', '))]]] : [] },
    ...(owner ? [{ title: 'People you introduced', note: 'We don’t say who: what they do with us is private.', items: (await Referral.find({ referrer: account }).sort(newest).lean()).map((r): Row[] => [['Date', r.createdAt], ['Step', r.status], ['Free month', r.reward?.plan]]) }] : []),
    ...(introduced ? [{ title: 'How you came to us', note: 'A client introduced you. We don’t say who.', items: [[['Date', introduced.createdAt], ['Step', introduced.status], ['Shared with them', introduced.quiet ? 'Only the free month' : 'How far things have got, without your name']] as Row[]] }] : []),
    ...(owner ? [{ title: 'Messages from the contact form', items: enquiries.map((e): Row[] => [['Sent', e.createdAt], ['Name', e.name], ['Email', e.email], ['Message', e.message]]) }] : []),
    { title: 'Your settings', items: [[
      ['Guide', prefs?.mascot && words(prefs.mascot)], ['Theme', prefs?.theme && words(prefs.theme)], ['Motion', prefs?.motion && words(prefs.motion)], ['Text size', prefs?.text && `${prefs.text}%`],
      ['Emails about project updates', prefs?.emails?.updates], ['Emails about meetings', prefs?.emails?.meetings], ['Emails about invoices', prefs?.emails?.invoices], ['Newsletter', newsletter],
    ]] },
    { title: 'Your agreement to our Terms and Privacy Policy', items: agreements.map((a) => [['Version', a.version], ['Agreed', a.at], ['Where', a.how === 'recorded' ? `You told us ${{ paper: 'on paper', email: 'by email', 'in-person': 'in person', phone: 'by phone' }[a.method ?? 'email']}, and Hectyk recorded it` : a.how === 'sign-up' ? 'When signing up' : 'In the portal'], ['IP address', a.ip], ['Browser', a.userAgent]]) },
    ...(signOuts.length ? [{ title: 'When you signed out instead of agreeing', items: signOuts.map((s): Row[] => [['Version', s.version], ['Last time', s.lastAt], ['Times', s.times]]) }] : []),
    { title: 'Notifications', items: notes.map((n) => [['Date', n.createdAt], ['Title', n.title], ['Message', n.body]]) },
  ];
}

/** Plain, self-contained HTML: no scripts, nothing loaded from anywhere, everything escaped. */
export function toPage(sections: Section[], who: string, now = new Date()): string {
  const item = (rows: Row[]) => { const r = rows.map(([k, v]) => [k, text(v)] as const).filter(([, v]) => v); return r.length ? `<dl>${r.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>` : ''; };
  const body = sections.map((s) => { const items = s.items.map(item).filter(Boolean); return `<section><h2>${esc(s.title)}</h2>${s.note ? `<p>${esc(s.note)}</p>` : ''}${items.join('') || '<p>Nothing here.</p>'}</section>`; }).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Your Hectyk data</title><style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:32px 20px;color:#08090b;background:#f5f5f7}h1{font-size:32px;line-height:1.1;margin:0 0 8px}h2{font-size:20px;margin:40px 0 12px}p{color:#5b5e66;margin:0 0 12px}
dl{display:grid;grid-template-columns:minmax(110px,190px) 1fr;gap:6px 16px;margin:0 0 10px;padding:16px;border-radius:16px;background:#fff}dt{color:#5b5e66}dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
@media(max-width:520px){dl{grid-template-columns:1fr;gap:0}dd{margin-bottom:8px}}@media(prefers-color-scheme:dark){body{color:#f5f5f7;background:#08090b}dl{background:#15171b}p,dt{color:#a0a3ab}}
</style></head><body><h1>Your Hectyk data</h1><p>${esc(who)} · ${esc(day(now))}. This file holds personal information, so keep it somewhere safe. If something is wrong or missing, email us.</p>
${body}
</body></html>`;
}
