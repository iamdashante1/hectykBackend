import type { Sender } from '../schemas/projectEmails.js';
import { logger } from '../lib/logger.js';
import { Membership } from '../models/Team.js';
import { contactEmail } from './clients.js';
import { notify, type EmailCategory } from './notify.js';
import { pushNotification } from './push.js';

/**
 * Most client messages are addressed to the account (its owner). These helpers also tell the rest of the owner's team,
 * each person through their own inbox and their own email choices. Never throw: a message never undoes the action.
 *
 *   projectId: only people who can see that project (members limited to other projects are left out).
 *   strict:    the item is hidden from limited members when it has no project (files, delivery items).
 *   billing:   only people who can see invoices (members the owner gave invoice access).
 */
interface Scope { projectId?: unknown; billing?: boolean; strict?: boolean }

async function membersOf(ownerId: string, { projectId, billing, strict }: Scope) {
  const members = await Membership.find({ ownerId }).lean();
  return members.filter((m) => {
    if (billing && !m.canBill) return false;
    // A member limited to some projects hears about those only. Admins always see every project.
    if (m.role !== 'admin' && m.allProjects === false) return projectId != null ? (m.projectIds ?? []).includes(String(projectId)) : !strict;
    return true;
  });
}

const log = (e: unknown) => logger.error({ source: 'team-notify', message: e instanceof Error ? e.message : String(e) });

/** The same in-app notice for every team member (the owner's is sent by the caller, as before). */
export async function pushToTeam(ownerId: string | undefined | null, note: { title: string; body?: string; url?: string }, category?: EmailCategory, scope: Scope = {}) {
  if (!ownerId) return;
  try {
    for (const m of await membersOf(ownerId, scope)) await pushNotification(m.memberId, note, category);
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
    const people: { id: string; email: string | null }[] = (await membersOf(ownerId, opts)).map((m) => ({ id: m.memberId, email: m.email }));
    if (opts.includeOwner) people.unshift({ id: ownerId, email: await contactEmail(ownerId) });
    for (const p of people) {
      if (!p.email || sent.has(p.email.toLowerCase())) continue;
      sent.add(p.email.toLowerCase());
      await notify({ to: p.email, recipientId: p.id, template: opts.template, data: opts.data, dedupeKey: `${opts.dedupeKey}:${p.id}`, sender: opts.sender });
    }
  } catch (e) { log(e); }
}
