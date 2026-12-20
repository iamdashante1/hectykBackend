import { clerkClient } from '@clerk/express';
import { env } from '../config/env.js';
import { clerkConfigured } from '../middleware/auth.js';

/**
 * The address we email a signed-in client. It comes from Clerk, not from the request, so nobody can make us send
 * mail to an arbitrary address by signing in and typing one. Null when Clerk isn't configured or has no address.
 */
export async function getUserEmail(clerkUserId: string): Promise<string | null> {
  if (!clerkConfigured) return null;
  try {
    const u = await clerkClient.users.getUser(clerkUserId);
    const primary = u.emailAddresses.find((e) => e.id === u.primaryEmailAddressId) ?? u.emailAddresses[0];
    return primary?.emailAddress ?? null;
  } catch {
    return null;
  }
}

export interface UserSummary { id: string; name: string; email: string }
const summarise = (u: Awaited<ReturnType<typeof clerkClient.users.getUser>>): UserSummary => {
  const primary = u.emailAddresses.find((e) => e.id === u.primaryEmailAddressId) ?? u.emailAddresses[0];
  return { id: u.id, name: [u.firstName, u.lastName].filter(Boolean).join(' '), email: primary?.emailAddress ?? '' };
};

/** Names and emails for a set of account ids, so staff screens show people rather than ids. Empty when Clerk isn't configured. */
export async function describeUsers(ids: string[]): Promise<Record<string, UserSummary>> {
  const unique = [...new Set(ids)].slice(0, 100);
  if (!clerkConfigured || unique.length === 0) return {};
  try {
    const { data } = await clerkClient.users.getUserList({ userId: unique, limit: 100 });
    return Object.fromEntries(data.map((u) => [u.id, summarise(u)]));
  } catch { return {}; }
}

/** Staff search for a client by name or email, to start a project or invoice for them. */
export async function searchUsers(query: string): Promise<UserSummary[]> {
  if (!clerkConfigured) return [];
  try {
    const { data } = await clerkClient.users.getUserList({ query, limit: 20 });
    return data.filter((u) => !['admin', 'team'].includes((u.publicMetadata as { role?: string })?.role ?? '')).map(summarise);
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
