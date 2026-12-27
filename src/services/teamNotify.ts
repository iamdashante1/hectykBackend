import type { Sender } from '../schemas/projectEmails.js';
import { logger } from '../lib/logger.js';
import { Membership, Organization } from '../models/Team.js';
import { Ban } from '../models/Ban.js';
import { isBannedAccount } from './bans.js';
import { contactEmail } from './clients.js';
import { notify, type EmailCategory } from './notify.js';
import { departmentsOf, isIn, personOf, projectsFor, seesInvoices } from './orgs.js';
import { pushNotification } from './push.js';

/**
 * Most client messages are addressed to the account (its owner). These helpers also tell the rest of the owner's team,
 * each person through their own inbox and their own email choices. Never throw: a message never undoes the action.
 *
 *   projectId: only people who can see that project (members limited to other projects are left out).
 *   strict:    the item is hidden from limited members when it has no project (files, delivery items).
 *   billing:   only people who can see invoices, and the organization's billing contact.
 */
interface Scope { projectId?: unknown; billing?: boolean; strict?: boolean }

async function membersOf(ownerId: string, { projectId, billing, strict }: Scope) {
  const members = await Membership.find({ ownerId }).lean();
  if (!members.length || await isBannedAccount(ownerId)) return []; // nobody in it can open anything
  const [departments, banned] = await Promise.all([departmentsOf(ownerId), Ban.distinct('clerkUserId', { clerkUserId: { $in: members.map((m) => m.memberId) } })]);
  return members.filter((m) => {
    if (banned.includes(m.memberId) || (billing && !seesInvoices(m))) return false;
    // Someone limited to some projects, their own or their departments', hears about those only.
    const only = projectsFor(m, departments);
    return !only || (projectId != null ? only.includes(String(projectId)) : !strict);
  });
}

const log = (e: unknown) => logger.error({ source: 'team-notify', message: e instanceof Error ? e.message : String(e) });

/**
 * Who hears about a request or meeting: whoever asked, while they are still in the organization, otherwise its owner. Someone
 * who left must not go on getting its messages. `person` is missing on older records and on what we booked ourselves.
 */
export async function askedBy(account: string, r: { email: string; openedBy?: string | null }): Promise<{ email: string | null; person: string }> {
  const owner = await personOf(account);
  if (!r.openedBy || await isIn(account, r.openedBy)) return { email: r.email, person: r.openedBy ?? owner };
  return { email: await contactEmail(account).catch(() => null), person: owner };
}

/** The same in-app notice for every team member (the owner's is sent by the caller, as before). */
export async function pushToTeam(ownerId: string | undefined | null, note: { title: string; body?: string; url?: string }, category?: EmailCategory, scope: Scope = {}) {
  if (!ownerId) return;
  try {
    for (const m of await membersOf(ownerId, scope)) await pushNotification(m.memberId, note, category, ownerId);
  } catch (e) { log(e); }
}

/**
 * The same email for everyone on the account the caller hasn't emailed already. `alreadySent` lists addresses that got it
 * (compared case-insensitively). `includeOwner` adds the owner too, for messages first sent to someone else (a meeting
 * booked by a member). Each person has their own dedupe key, so a retry never sends twice.
 */
export async function emailTeam(opts: Scope & {
  ownerId: string | undefined | null; template: string; data: Record<string, string>; dedupeKey: string;
  alreadySent?: (string | null | undefined)[]; includeOwner?: boolean; sender?: Sender;
}) {
  const { ownerId } = opts;
  if (!ownerId) return;
  try {
    const sent = new Set(opts.alreadySent?.filter(Boolean).map((e) => e!.toLowerCase()));
    const people: { id: string; email: string | null; outside?: true }[] = (await membersOf(ownerId, opts)).map((m) => ({ id: m.memberId, email: m.email }));
    if (opts.includeOwner) people.unshift({ id: ownerId, email: await contactEmail(ownerId) });
    if (opts.billing && !(await isBannedAccount(ownerId))) {
      // The billing contact on the organization's profile may not have a login.
      const to = (await Organization.findOne({ accountId: ownerId }).select('billingEmail').lean())?.billingEmail;
      if (to) people.push({ id: 'billing', email: to, outside: true });
    }
    for (const p of people) {
      if (!p.email || sent.has(p.email.toLowerCase())) continue;
      sent.add(p.email.toLowerCase());
      await notify({ to: p.email, recipientId: p.outside ? undefined : p.id, template: opts.template, data: opts.data, dedupeKey: `${opts.dedupeKey}:${p.id}`, sender: opts.sender });
    }
  } catch (e) { log(e); }
}
