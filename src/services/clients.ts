import { greetingName } from '../lib/greeting.js';
import { LOCAL_PREFIX } from '../lib/links.js';
import { Client } from '../models/Admin.js';
import { Preference } from '../models/Work.js';
import { describeUsers, getUserEmail, type UserSummary } from './identity.js';
import { personOf } from './orgs.js';

export type ClientSummary = UserSummary & { local?: true; phone?: string; company?: string; notes?: string };

/** Adds the guide each person picked in the portal (`mascot`), which is their picture there and in the app. Left out until they pick one. */
export async function withGuides<T extends { id: string }>(people: T[]): Promise<(T & { mascot?: string })[]> {
  if (!people.length) return people;
  const picked = await Preference.find({ clerkUserId: { $in: people.map((p) => p.id) }, mascot: { $type: 'string' } }).select('clerkUserId mascot').lean();
  const by = new Map(picked.map((p) => [p.clerkUserId, p.mascot!]));
  return people.map((p) => (by.has(p.id) ? { ...p, mascot: by.get(p.id)! } : p));
}

/** Makes user text safe to use inside a RegExp (search by name/email). */
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const toSummary = (c: { _id: unknown; name: string; email?: string | null; phone?: string | null; company?: string | null; notes?: string | null }): ClientSummary => ({
  id: `${LOCAL_PREFIX}${String(c._id)}`, name: c.name, email: c.email ?? '', local: true,
  ...(c.phone ? { phone: c.phone } : {}), ...(c.company ? { company: c.company } : {}), ...(c.notes ? { notes: c.notes } : {}),
});

/** Clients without an account, optionally filtered by name/email/company. Linked ones are left out (they're Clerk users now). */
export async function searchLocalClients(query: string): Promise<ClientSummary[]> {
  const q = query.trim();
  const filter: Record<string, unknown> = { linkedTo: { $exists: false } };
  if (q) filter.$or = ['name', 'email', 'company'].map((k) => ({ [k]: { $regex: escapeRegex(q), $options: 'i' } }));
  return (await Client.find(filter).sort({ name: 1 }).limit(200).lean()).map(toSummary);
}

/** Summaries for local ids (others are ignored). */
export async function describeLocalClients(ids: string[]): Promise<Record<string, ClientSummary>> {
  const oids = ids.filter((id) => id.startsWith(LOCAL_PREFIX)).map((id) => id.slice(LOCAL_PREFIX.length)).filter((id) => /^[a-f0-9]{24}$/i.test(id));
  if (!oids.length) return {};
  return Object.fromEntries((await Client.find({ _id: { $in: oids } }).lean()).map((c) => [`${LOCAL_PREFIX}${String(c._id)}`, toSummary(c)]));
}

/** Where to email a client: our own record for a local client, otherwise their verified Clerk address. Null when unknown. */
export async function contactEmail(clientId: string): Promise<string | null> {
  if (clientId.startsWith(LOCAL_PREFIX)) {
    const oid = clientId.slice(LOCAL_PREFIX.length);
    if (!/^[a-f0-9]{24}$/i.test(oid)) return null;
    return (await Client.findById(oid).select('email').lean())?.email ?? null;
  }
  return getUserEmail(clientId);
}

/** What to call a client in an email: their first name, or the business's whole name. Null when we don't know one. */
export async function contactFirstName(clientId: string): Promise<string | null> {
  const who = await personOf(clientId); // an organization's owner, not its name
  const c = clientId.startsWith(LOCAL_PREFIX) ? (await describeLocalClients([clientId]))[clientId] : (await describeUsers([who]))[who];
  return greetingName(c?.name ?? '') || null;
}
