import raw from '../catalog/legal.json' with { type: 'json' };
import rawTexts from '../catalog/legalTexts.json' with { type: 'json' };
import { calendarDay, ymd } from '../lib/dates.js';
import { HttpError, notFound } from '../lib/errors.js';
import { env } from '../config/env.js';
import { isLocalClient, LOCAL_PREFIX } from '../lib/links.js';
import { Client } from '../models/Admin.js';
import { renderEmail } from '../email/templates.js';
import { Agreement, LegalNotice, LegalSignOut, type RECORD_METHODS } from '../models/Agreement.js';
import { Closure } from '../models/Closure.js';
import { EmailLog } from '../models/EmailLog.js';
import { describeUsers, listClients, listStaff } from './identity.js';
import { notify } from './notify.js';
import { notifyPeople } from './push.js';

/**
 * Which Terms and Privacy Policy people have agreed to. The wording is on the website (Frontend/src/marketing/data/legal.ts); its
 * version and big changes are in catalog/legal.json, which the website copies with `npm run catalog`.
 *
 * To publish a change: edit the wording, raise `version` and `updated`. Only a change that matters to clients goes in `changes`,
 * with 2 to 5 plain sentences and an `effective` date far enough ahead to email everyone first (NOTICE_DAYS). Entries stay in the list.
 * `npm run catalog` in Frontend also keeps a copy of each version's wording in catalog/legalTexts.json, which is what people agreed to.
 */
export interface LegalChange {
  version: string; effective: string; documents: ('terms' | 'privacy')[]; summary: string[];
  /** The version everybody was first asked to agree to. Nothing had changed for them, so it is not announced. */
  first?: boolean;
}
export interface Legal { version: string; effective: string; updated: string; changes: LegalChange[] }
export const LEGAL = raw as Legal;

/** Word for word, as on the website while that version was current. Never edited: written once per version by Frontend/scripts/sync-catalog.mjs. */
export interface LegalDocument { title: string; intro: string; sections: [title: string, clauses: string[]][] }
export interface LegalText { effective: string; terms: LegalDocument; privacy: LegalDocument }
export const LEGAL_TEXTS = rawTexts as unknown as Record<string, LegalText>;
export function textOf(version: string) {
  if (!Object.hasOwn(LEGAL_TEXTS, version)) throw notFound('Version');
  return { version, ...LEGAL_TEXTS[version]! };
}

/** The newest version that has taken effect: until its day comes, a newer one is only an announcement. */
export function inForce(now = new Date(), texts: Record<string, Pick<LegalText, 'effective'>> = LEGAL_TEXTS): string | undefined {
  return Object.keys(texts).filter((v) => texts[v]!.effective <= ymd(now)).sort(newer).at(-1);
}
/** Referrals are in the Terms and Privacy Policy from this version on, so they can't be switched on before it is in force. */
const REFERRALS_FROM = '3.3';
export const referralTermsInForce = (now = new Date(), texts?: Record<string, Pick<LegalText, 'effective'>>) => { const v = inForce(now, texts); return !!v && newer(v, REFERRALS_FROM) >= 0; };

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

/** The big changes that have been approved, so clients may be told about them. */
const approvedVersions = async (legal: Legal) => new Set((await LegalNotice.find({ _id: { $in: legal.changes.map((c) => c.version) }, approvedAt: { $exists: true } }).select('_id').lean()).map((n) => n._id));

/** What to put in front of someone when they open the portal: nothing, or the changes since they last agreed. */
export async function askFor(clerkUserId: string, now = new Date(), legal = LEGAL): Promise<LegalAsk | null> {
  const agreed = (await Agreement.find({ clerkUserId }).select('version').lean()).map((a) => a.version).sort(newer).at(-1);
  return pickAsk(agreed, await approvedVersions(legal), now, legal);
}
function pickAsk(agreed: string | undefined, approved: Set<string>, now: Date, legal: Legal): LegalAsk | null {
  if (!agreed) return { kind: 'first', effective: legal.effective, documents: ['terms', 'privacy'], summary: [] };
  const since = legal.changes.filter((c) => newer(c.version, agreed) > 0);
  if (!since.length) return null;
  const open = since.filter((c) => c.first || approved.has(c.version));
  if (!open.length) return null;
  const inEffect = open.filter((c) => effectiveAt(c) <= now);
  return {
    kind: inEffect.length ? 'changed' : 'upcoming', effective: (inEffect[0] ?? open[0]).effective,
    documents: [...new Set(open.flatMap((c) => c.documents))], summary: open.flatMap((c) => c.summary),
  };
}

/** Saved once: agreeing twice (two tabs, a retry) keeps the first. */
export async function agree(who: { clerkUserId: string; ip: string; userAgent: string }, version: string, how: 'sign-up' | 'portal' | 'app', legal = LEGAL) {
  // They must have been shown the wording that is on the website now.
  if (version !== legal.version) throw new HttpError(409, 'other_version', 'Our Terms were updated while this page was open. Refresh the page to see the latest.');
  try {
    await Agreement.updateOne({ clerkUserId: who.clerkUserId, version }, { $setOnInsert: { how, at: new Date(), ip: who.ip, userAgent: who.userAgent.slice(0, 300) } }, { upsert: true });
  } catch (e) { if ((e as { code?: number }).code !== 11000) throw e; }
}

/** They pressed Sign out on the pop-up. Only counts while there is something to agree to (they may have agreed in another tab). */
export async function signedOutInstead(clerkUserId: string, version: string, now = new Date(), legal = LEGAL) {
  if (version !== legal.version || !(await askFor(clerkUserId, now, legal))) return;
  const save = () => LegalSignOut.updateOne({ clerkUserId, version }, { $setOnInsert: { firstAt: now }, $set: { lastAt: now }, $inc: { times: 1 } }, { upsert: true });
  try { await save(); } catch (e) { if ((e as { code?: number }).code !== 11000) throw e; await save(); } // two tabs at once: the other one made it
}

const localClients = async () => (await Client.find({ linkedTo: { $exists: false } }).select('name email').sort({ name: 1 }).lean())
  .map((c) => ({ id: `${LOCAL_PREFIX}${String(c._id)}`, name: c.name, email: c.email ?? '', local: true as const }));

/**
 * An admin writes down that a client agreed another way. Only the wording that is current, because that is what we can show they
 * agreed to, and never over an agreement that is already there.
 */
export async function recordFor(id: string, by: string, r: { version: string; method: (typeof RECORD_METHODS)[number]; date: string; note: string }, now = new Date(), legal = LEGAL) {
  if (r.version !== legal.version) throw new HttpError(409, 'other_version', `Version ${legal.version} is the latest now. Go back, refresh, and record that one.`);
  if (r.date > ymd(now)) throw new HttpError(422, 'future_date', 'That day hasn’t come yet. Pick the day they agreed.');
  if (r.date < legal.updated) throw new HttpError(422, 'too_early', `Version ${legal.version} was written on ${calendarDay(new Date(legal.updated))}, so they can’t have agreed to it before then.`);
  const client = (isLocalClient(id) ? await localClients() : await listClients()).find((c) => c.id === id);
  if (!client) throw notFound('Client');
  const noon = new Date(`${r.date}T12:00:00-05:00`), taken = () => new HttpError(409, 'already_agreed', `They have already agreed to version ${legal.version}.`);
  if (await Agreement.exists({ clerkUserId: id, version: r.version })) throw taken();
  try {
    await Agreement.create({ clerkUserId: id, version: r.version, how: 'recorded', at: noon < now ? noon : now, method: r.method, note: r.note, recordedBy: by, recordedAt: now });
  } catch (e) { if ((e as { code?: number }).code === 11000) throw taken(); throw e; }
  return client;
}

/** A client we added ourselves now has an account. What they agreed to there themselves stays; the rest comes along. */
export async function moveAgreements(from: string, to: string) {
  const have = await Agreement.find({ clerkUserId: to }).distinct('version');
  await Agreement.updateMany({ clerkUserId: from, version: { $nin: have } }, { $set: { clerkUserId: to } });
}

export interface Standing {
  id: string; name: string; email: string;
  /** Has no portal account, so nothing can ask them. */
  local?: true;
  /** Newest first. Empty: never agreed to anything. */
  agreements: {
    version: string; at: Date; how: 'sign-up' | 'portal' | 'app' | 'recorded';
    /** Only when an admin wrote it down for them. */
    recorded?: { by: string; at: Date; method: string; note?: string };
  }[];
  signOuts: { version: string; firstAt: Date; lastAt: Date; times: number }[];
  /** latest: agreed to the version on the website now. older: to an earlier one. */
  state: 'latest' | 'older' | 'never';
  /** Whether the portal (or for our team, the app) asks them to agree when they next open it. An older version isn't asked about when only small wording changed since. */
  asked: boolean;
}
/** For the app: which version every client and team member has agreed to, and who signed out instead. */
export async function standings(now = new Date(), legal = LEGAL): Promise<{ version: string; updated: string; people: Standing[]; team: Standing[] }> {
  const [clients, locals, staff, agreements, signOuts, approved] = await Promise.all([
    listClients(), localClients(), listStaff(), Agreement.find().select('-ip -userAgent').lean(), LegalSignOut.find().lean(), approvedVersions(legal),
  ]);
  const recorders = await describeUsers(agreements.flatMap((a) => a.recordedBy ?? []));
  const byPerson = <T extends { clerkUserId: string; version: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) m.set(r.clerkUserId, [...(m.get(r.clerkUserId) ?? []), r]);
    for (const list of m.values()) list.sort((a, b) => newer(b.version, a.version));
    return m;
  };
  const agreed = byPerson(agreements), out = byPerson(signOuts);
  const standing = ({ id, name, email, local }: { id: string; name: string; email: string; local?: true }): Standing => {
    const mine = agreed.get(id) ?? [], last = mine[0]?.version;
    return {
      id, name, email, ...(local ? { local } : {}),
      agreements: mine.map(({ version, at, how, method, note, recordedBy, recordedAt }) => ({
        version, at, how,
        ...(how === 'recorded' ? { recorded: { by: recorders[recordedBy ?? '']?.name || 'an admin', at: recordedAt ?? at, method: method ?? '', ...(note ? { note } : {}) } } : {}),
      })),
      signOuts: (out.get(id) ?? []).map(({ version, firstAt, lastAt, times }) => ({ version, firstAt, lastAt, times })),
      state: !last ? 'never' : newer(last, legal.version) >= 0 ? 'latest' : 'older',
      asked: !local && !!pickAsk(last, approved, now, legal),
    };
  };
  return { version: legal.version, updated: legal.updated, people: [...clients, ...locals].map(standing), team: staff.filter((s) => !s.pending).map(({ id, name, email }) => standing({ id, name, email })) };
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

/** The last day an admin can approve it: the whole day before the notice would become too short. */
const approveBy = (c: LegalChange) => ymd(new Date(effectiveAt(c).getTime() - NOTICE_DAYS * DAY - 1));
/** For the app's Home: changes no admin has approved yet. `late`: too close to the date, so it has to be moved first. */
export async function waitingForApproval(now = new Date(), legal = LEGAL) {
  const approved = await approvedVersions(legal);
  return announced(legal).filter((c) => !approved.has(c.version)).map((c) => ({ version: c.version, documents: names(c), effective: c.effective, approveBy: approveBy(c), late: tooLate(c, now) }));
}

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
  const ids = (await listClients()).map((c) => c.id), people = ids.length;
  const agreedTo = async (version: string) => (await Agreement.distinct('clerkUserId', { clerkUserId: { $in: ids }, version: { $in: (await Agreement.distinct('version')).filter((v) => newer(v, version) >= 0) } })).length;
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
