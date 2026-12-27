import { clerkClient } from '@clerk/express';
import { env } from '../config/env.js';
import { HttpError } from '../lib/errors.js';
import { clerkConfigured } from '../middleware/auth.js';
import { Closure } from '../models/Closure.js';
import { Organization } from '../models/Team.js';
import { isOrgId } from '../lib/links.js';
import { personOf } from './orgs.js';

/**
 * The address we email a signed-in client. It comes from Clerk, not from the request, so nobody can make us send
 * mail to an arbitrary address by signing in and typing one. An organization's id gives its owner's address. Null when Clerk isn't configured or has no address.
 */
export async function getUserEmail(clerkUserId: string): Promise<string | null> {
  if (!clerkConfigured) return null;
  try {
    const u = await clerkClient.users.getUser(await personOf(clerkUserId));
    const primary = u.emailAddresses.find((e) => e.id === u.primaryEmailAddressId) ?? u.emailAddresses[0];
    return primary?.emailAddress ?? null;
  } catch {
    return null;
  }
}

/** Whether the account has proved this address is theirs. Anything handed over because of an email must ask this first. */
export async function hasVerifiedEmail(clerkUserId: string, email: string): Promise<boolean> {
  if (!clerkConfigured) return false;
  const u = await clerkClient.users.getUser(await personOf(clerkUserId));
  return u.emailAddresses.some((e) => e.emailAddress.toLowerCase() === email.toLowerCase() && e.verification?.status === 'verified');
}

/** imageUrl, phone, jobTitle and company are only present when the person added them in Settings → Profile. */
export interface UserSummary { id: string; name: string; email: string; imageUrl?: string; phone?: string; jobTitle?: string; company?: string; /** An organization someone started besides their own account: who owns it. */ owner?: { id: string; name: string } }
/** The optional profile fields the portal saves on the user's own (user-editable) metadata: shown to staff, never trusted for access. */
export const profileOf = (meta: unknown) => {
  const p = (meta as { profile?: Record<string, unknown> } | null)?.profile ?? {};
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  return { phone: text(p.phone, 20), jobTitle: text(p.jobTitle, 80), company: text(p.company, 120) };
};
const summarise = (u: Awaited<ReturnType<typeof clerkClient.users.getUser>>): UserSummary => {
  const primary = u.emailAddresses.find((e) => e.id === u.primaryEmailAddressId) ?? u.emailAddresses[0];
  const extra = Object.fromEntries(Object.entries({ imageUrl: u.hasImage ? u.imageUrl : undefined, ...profileOf(u.unsafeMetadata) }).filter(([, v]) => v));
  return { id: u.id, name: [u.firstName, u.lastName].filter(Boolean).join(' '), email: primary?.emailAddress ?? '', ...extra };
};

/** Names and emails for a set of account ids, so staff screens show people rather than ids. Empty when Clerk isn't configured. */
export async function describeUsers(ids: string[]): Promise<Record<string, UserSummary>> {
  const orgs = await Organization.find({ accountId: { $in: ids } }).select('accountId ownerPerson name').lean();
  const extra = orgs.filter((o) => isOrgId(o.accountId));
  const found = await describePeople([...ids.filter((id) => !isOrgId(id)), ...extra.map((o) => o.ownerPerson)]);
  // An organization is reached through its owner, and is shown by its own name.
  for (const o of extra) { const p = found[o.ownerPerson]; if (p) found[o.accountId] = { id: o.accountId, name: o.name || p.name, email: p.email, company: o.name ?? undefined, owner: { id: p.id, name: p.name } }; }
  for (const o of orgs) { const p = found[o.accountId]; if (p && o.name) found[o.accountId] = { ...p, company: o.name }; }
  return Object.fromEntries(ids.flatMap((id) => (found[id] ? [[id, found[id]]] : [])));
}
async function describePeople(ids: string[]): Promise<Record<string, UserSummary>> {
  const unique = [...new Set(ids)].slice(0, 100);
  if (!clerkConfigured || unique.length === 0) return {};
  try {
    const { data } = await clerkClient.users.getUserList({ userId: unique, limit: 100 });
    const found = Object.fromEntries(data.map((u) => [u.id, summarise(u)]));
    // Someone who deleted their account: the login is gone, the name on what we keep isn't.
    const gone = unique.filter((id) => !found[id]);
    if (gone.length) for (const c of await Closure.find({ clerkUserId: { $in: gone } }).select('clerkUserId name').lean()) found[c.clerkUserId] = { id: c.clerkUserId, name: c.name, email: '' };
    return found;
  } catch { return {}; }
}

/** Staff search for a client by name or email, to start a project or invoice for them. */
export async function searchUsers(query: string): Promise<UserSummary[]> {
  if (!clerkConfigured) return [];
  try {
    // The app opens with the whole list, so every page is read (up to 2,000 accounts, as in listStaff).
    const people: Awaited<ReturnType<typeof clerkClient.users.getUserList>>['data'] = [];
    for (let offset = 0; offset < 2000; offset += 500) {
      const { data } = await clerkClient.users.getUserList({ ...(query ? { query } : {}), limit: 500, offset });
      people.push(...data);
      if (data.length < 500) break;
    }
    return people.filter((u) => !['admin', 'team'].includes((u.publicMetadata as { role?: string })?.role ?? '')).map(summarise);
  } catch { return []; }
}

/**
 * Invites someone to the client portal by email (Clerk sends the invitation). 'exists' when they already have an
 * account or a pending invite, 'unavailable' when Clerk isn't configured or refused.
 */
export async function inviteUser(email: string, name?: string): Promise<'sent' | 'exists' | 'unavailable'> {
  if (!clerkConfigured) return 'unavailable';
  try {
    const { data } = await clerkClient.users.getUserList({ emailAddress: [email], limit: 1 });
    if (data.length) return 'exists';
    await clerkClient.invitations.createInvitation({ emailAddress: email, redirectUrl: `${env.APP_URL}/sign-up`, publicMetadata: name ? { invitedName: name } : undefined, ignoreExisting: true });
    return 'sent';
  } catch (e) {
    const status = (e as { status?: number }).status;
    return status === 422 || status === 409 ? 'exists' : 'unavailable';
  }
}

// ---------- studio staff (admin / team) ----------
export type StaffRole = 'admin' | 'team';
export interface StaffMember { id: string; name: string; email: string; role: StaffRole; pending?: boolean }
const staffRoleOf = (meta: unknown): StaffRole | null => {
  const r = (meta as { role?: unknown } | null)?.role;
  return r === 'admin' || r === 'team' ? r : null;
};

/** Everyone with studio access, plus pending invitations that will grant it. Clerk has no metadata filter, so this
 * pages through the users (fine at studio scale: a few hundred accounts). */
export async function listStaff(): Promise<StaffMember[]> {
  const out: StaffMember[] = [];
  for (let offset = 0; offset < 2000; offset += 500) {
    const { data } = await clerkClient.users.getUserList({ limit: 500, offset });
    for (const u of data) { const role = staffRoleOf(u.publicMetadata); if (role) out.push({ ...summarise(u), role }); }
    if (data.length < 500) break;
  }
  const { data: invites } = await clerkClient.invitations.getInvitationList({ status: 'pending', limit: 100 });
  for (const i of invites) { const role = staffRoleOf(i.publicMetadata); if (role) out.push({ id: i.id, name: '', email: i.emailAddress, role, pending: true }); }
  return out;
}

/** Every client account with an address, for the rare email that goes to all of them. Throws when Clerk can't be reached. */
export async function listClients(): Promise<(UserSummary & { createdAt?: number })[]> {
  const out: (UserSummary & { createdAt?: number })[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data } = await clerkClient.users.getUserList({ limit: 500, offset, orderBy: '+created_at' });
    for (const u of data) { const s = summarise(u); if (!staffRoleOf(u.publicMetadata) && s.email) out.push({ ...s, createdAt: u.createdAt }); }
    if (data.length < 500) return out;
  }
}

/** The account with this email, if there is one. */
export async function findUserByEmail(email: string): Promise<{ id: string; role: StaffRole | null; summary: UserSummary } | null> {
  const { data } = await clerkClient.users.getUserList({ emailAddress: [email], limit: 1 });
  const u = data[0];
  return u ? { id: u.id, role: staffRoleOf(u.publicMetadata), summary: summarise(u) } : null;
}

/** Sets (or with null, removes) a user's studio role. Other public metadata is kept. */
/**
 * Onboarding status on the user's own Clerk record (publicMetadata.onboarded), set when they submit onboarding.
 * Clerk merges metadata, so the role and anything else stored there are kept.
 */
export async function setOnboarded(userId: string): Promise<void> {
  if (!clerkConfigured || isOrgId(userId)) return; // about the person's own account only
  await clerkClient.users.updateUserMetadata(userId, { publicMetadata: { onboarded: true } });
}

/** True when the user's Clerk record says onboarding is done. Clerk unreachable: false (the database still decides). */
export async function isOnboarded(userId: string): Promise<boolean> {
  if (!clerkConfigured || isOrgId(userId)) return false;
  try { return (await clerkClient.users.getUser(userId)).publicMetadata?.onboarded === true; } catch { return false; }
}

export async function setStaffRole(userId: string, role: StaffRole | null): Promise<UserSummary> {
  return summarise(await clerkClient.users.updateUserMetadata(userId, { publicMetadata: { role } }));
}

/** Invites someone who has no account yet; the role is applied to the account Clerk creates when they accept. */
export async function inviteStaff(email: string, role: StaffRole): Promise<string> {
  const i = await clerkClient.invitations.createInvitation({ emailAddress: email, redirectUrl: `${env.APP_URL}/sign-up`, publicMetadata: { role }, ignoreExisting: true });
  return i.id;
}

export async function revokeStaffInvitation(invitationId: string): Promise<void> {
  await clerkClient.invitations.revokeInvitation(invitationId);
}

// ---------- deleting an account (services/closure.ts) ----------
const statusOf = (e: unknown) => (e as { status?: number } | null)?.status;
const unavailable = () => new HttpError(503, 'unavailable', 'We couldn’t reach our sign-in service. Try again in a minute.');

export async function hasPassword(clerkUserId: string): Promise<boolean> {
  try { return (await clerkClient.users.getUser(clerkUserId)).passwordEnabled; } catch { throw unavailable(); }
}

/** Whether this is their password. Clerk checks it; it is never stored or logged here. */
export async function passwordMatches(clerkUserId: string, password: string): Promise<boolean> {
  try { await clerkClient.users.verifyPassword({ userId: clerkUserId, password }); return true; }
  catch (e) {
    if ([400, 422].includes(statusOf(e) ?? 0)) return false;
    throw unavailable();
  }
}

/** Ends their sessions and refuses the login from now on. Already deleted counts as done; anything else throws, so it is retried. */
export async function lockLogin(clerkUserId: string) {
  try { await clerkClient.users.banUser(clerkUserId); } catch (e) { if (statusOf(e) !== 404) throw e; }
}
export async function deleteLogin(clerkUserId: string) {
  try { await clerkClient.users.deleteUser(clerkUserId); } catch (e) { if (statusOf(e) !== 404) throw e; }
}
