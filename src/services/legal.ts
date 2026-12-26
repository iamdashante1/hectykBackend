import raw from '../catalog/legal.json' with { type: 'json' };
import { calendarDay } from '../lib/dates.js';
import { HttpError, notFound } from '../lib/errors.js';
import { env } from '../config/env.js';
import { renderEmail } from '../email/templates.js';
import { Agreement, LegalNotice } from '../models/Agreement.js';
import { Closure } from '../models/Closure.js';
import { EmailLog } from '../models/EmailLog.js';
import { listClients, listStaff } from './identity.js';
import { notify } from './notify.js';
import { notifyPeople } from './push.js';

/**
 * Which Terms and Privacy Policy people have agreed to. The wording is on the website (Frontend/src/marketing/data/legal.ts); its
 * version and big changes are in catalog/legal.json, which the website copies with `npm run catalog`.
 *
 * To publish a change: edit the wording, raise `version` and `updated`. Only a change that matters to clients goes in `changes`,
 * with 2 to 5 plain sentences and an `effective` date far enough ahead to email everyone first (NOTICE_DAYS). Entries stay in the list.
 */
export interface LegalChange {
  version: string; effective: string; documents: ('terms' | 'privacy')[]; summary: string[];
  /** The version everybody was first asked to agree to. Nothing had changed for them, so it is not announced. */
  first?: boolean;
}
export interface Legal { version: string; effective: string; updated: string; changes: LegalChange[] }
export const LEGAL = raw as Legal;

/** 3.10 is after 3.9. */
export function newer(a: string, b: string): number {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; }
  return 0;
}
/** The start of the day it takes effect, in Jamaica. */
export const effectiveAt = (c: LegalChange) => new Date(`${c.effective}T00:00:00-05:00`);

export interface LegalAsk extends Pick<LegalChange, 'effective' | 'documents' | 'summary'> {
  /** first: never agreed to anything. upcoming: may be left until it takes effect. changed: in effect now. */
  kind: 'first' | 'upcoming' | 'changed';
}

/** What to put in front of someone when they open the portal: nothing, or the changes since they last agreed. */
export async function askFor(clerkUserId: string, now = new Date(), legal = LEGAL): Promise<LegalAsk | null> {
  const agreed = (await Agreement.find({ clerkUserId }).select('version').lean()).map((a) => a.version).sort(newer).at(-1);
  if (!agreed) return { kind: 'first', effective: legal.effective, documents: ['terms', 'privacy'], summary: [] };
  const since = legal.changes.filter((c) => newer(c.version, agreed) > 0);
  if (!since.length) return null;
  const approved = new Set((await LegalNotice.find({ _id: { $in: since.map((c) => c.version) }, approvedAt: { $exists: true } }).select('_id').lean()).map((n) => n._id));
  const open = since.filter((c) => c.first || approved.has(c.version));
  if (!open.length) return null;
  const inEffect = open.filter((c) => effectiveAt(c) <= now);
  return {
    kind: inEffect.length ? 'changed' : 'upcoming', effective: (inEffect[0] ?? open[0]).effective,
    documents: [...new Set(open.flatMap((c) => c.documents))], summary: open.flatMap((c) => c.summary),
  };
}

/** Saved once: agreeing twice (two tabs, a retry) keeps the first. */
export async function agree(who: { clerkUserId: string; ip: string; userAgent: string }, version: string, how: 'sign-up' | 'portal', legal = LEGAL) {
  // They must have been shown the wording that is on the website now.
  if (version !== legal.version) throw new HttpError(409, 'other_version', 'Our Terms were updated while this page was open. Refresh the page to see the latest.');
  try {
    await Agreement.updateOne({ clerkUserId: who.clerkUserId, version }, { $setOnInsert: { how, at: new Date(), ip: who.ip, userAgent: who.userAgent.slice(0, 300) } }, { upsert: true });
  } catch (e) { if ((e as { code?: number }).code !== 11000) throw e; }
}

// ---- announcing a big change: an admin approves it in the app, then every account holder is emailed ----

/** What the documents promise is notice before a change takes effect; this is how much, at least. */
export const NOTICE_DAYS = 7;
const DAY = 864e5;
const announced = (legal: Legal) => legal.changes.filter((c) => !c.first);
const names = (c: LegalChange) => (c.documents.length > 1 ? 'Terms and Privacy Policy' : c.documents[0] === 'privacy' ? 'Privacy Policy' : 'Terms & Conditions');
const tooLate = (c: LegalChange, now: Date) => effectiveAt(c).getTime() - now.getTime() < NOTICE_DAYS * DAY;
const emailData = (c: LegalChange): Record<string, string> => ({
  legal_documents: names(c), effective_date: calendarDay(new Date(c.effective)), legal_url: `${env.APP_URL.replace(/\/$/, '')}/legal/${c.documents.length > 1 ? 'terms' : c.documents[0]}`,
  ...Object.fromEntries(c.summary.map((s, i) => [`change_${i + 1}`, s])),
});
const key = (version: string) => `legal-${version}-`;

/** Tells the admins, once, that a change is waiting for them. */
export async function askAdmins(now = new Date(), legal = LEGAL): Promise<number> {
  let asked = 0;
  for (const c of announced(legal)) {
    if (await LegalNotice.exists({ _id: c.version })) continue;
    const admins = (await listStaff()).filter((s) => s.role === 'admin' && !s.pending).map((s) => s.id); // before claiming it: Clerk may be down
    if (!admins.length) continue;
    try { await LegalNotice.create({ _id: c.version, askedAt: now }); }
    catch (e) { if ((e as { code?: number }).code === 11000) continue; throw e; }
    await notifyPeople(admins, { title: `New ${names(c)} ready to announce`, body: `Takes effect ${calendarDay(new Date(c.effective))}. Tap to check it and email your clients.`, url: '/(app)/legal' });
    asked++;
  }
  return asked;
}

export async function approve(version: string, by: string, now = new Date(), legal = LEGAL) {
  const c = announced(legal).find((x) => x.version === version);
  if (!c) throw notFound('Change');
  if (await LegalNotice.exists({ _id: version, approvedAt: { $exists: true } })) return c; // two taps, or two admins
  if (tooLate(c, now)) throw new HttpError(409, 'too_late', `Clients need at least ${NOTICE_DAYS} days’ notice. Move the date it takes effect, then approve it.`);
  await LegalNotice.updateOne({ _id: version, approvedAt: { $exists: false } }, { $set: { approvedAt: now, approvedBy: by } }, { upsert: true }).catch((e: { code?: number }) => { if (e.code !== 11000) throw e; });
  return c;
}

/** Emails everyone who had an account when it was approved. Each address once; the ones that fail are tried again for a day. */
export async function sendAnnouncements(now = new Date(), legal = LEGAL): Promise<string> {
  const done: string[] = [];
  for (const n of await LegalNotice.find({ approvedAt: { $exists: true }, finishedAt: { $exists: false } }).lean()) {
    const c = legal.changes.find((x) => x.version === n._id);
    if (!c) continue;
    const closed = new Set((await Closure.find().select('clerkUserId').lean()).map((x) => x.clerkUserId));
    let failed = 0, sent = 0;
    for (const u of await listClients()) {
      if (closed.has(u.id) || (u.createdAt && u.createdAt > n.approvedAt!.getTime())) continue;
      const r = await notify({ to: u.email, template: 'legal-update', data: emailData(c), dedupeKey: `${key(c.version)}${u.id}`, recipientId: u.id });
      if (r.status === 'failed') failed++; else if (r.status === 'accepted') sent++;
    }
    if (!failed || now.getTime() - n.approvedAt!.getTime() > DAY) await LegalNotice.updateOne({ _id: n._id }, { $set: { finishedAt: now } });
    if (sent || failed) done.push(`${c.version}: ${sent} sent, ${failed} failed`);
  }
  return done.join('; ');
}

/** For the app: every big change, newest first, and how far it has got. */
export async function progress(now = new Date(), legal = LEGAL) {
  const people = (await listClients()).length;
  const agreedTo = async (version: string) => (await Agreement.distinct('clerkUserId', { version: { $in: (await Agreement.distinct('version')).filter((v) => newer(v, version) >= 0) } })).length;
  const changes = await Promise.all([...announced(legal)].sort((a, b) => newer(b.version, a.version)).map(async (c) => {
    const [n, sent, failed, agreed] = await Promise.all([
      LegalNotice.findById(c.version).lean(),
      EmailLog.countDocuments({ template: 'legal-update', dedupeKey: { $gte: key(c.version), $lt: `${key(c.version)}\uffff` }, status: 'accepted' }),
      EmailLog.countDocuments({ template: 'legal-update', dedupeKey: { $gte: key(c.version), $lt: `${key(c.version)}\uffff` }, status: 'failed' }),
      agreedTo(c.version),
    ]);
    let preview: { subject: string; text: string } | null = null;
    try { const { subject, text } = renderEmail('legal-update', emailData(c), { allowHttp: true, defaults: { team_email: 'support@hectyk.com' } }); preview = { subject, text }; } catch { /* shown without it */ }
    return {
      version: c.version, documents: names(c), effective: c.effective, summary: c.summary, preview, sent, failed, agreed,
      state: n?.finishedAt ? 'sent' : n?.approvedAt ? 'sending' : tooLate(c, now) ? 'late' : 'waiting', approvedAt: n?.approvedAt,
    };
  }));
  const first = legal.changes.find((c) => c.first);
  return { version: legal.version, people, agreed: await agreedTo(first?.version ?? legal.version), noticeDays: NOTICE_DAYS, changes };
}
