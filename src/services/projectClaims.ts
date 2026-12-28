import { randomInt } from 'node:crypto';
import type { Request } from 'express';
import { audit } from '../lib/audit.js';
import { HttpError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { isLocalClient, LOCAL_PREFIX } from '../lib/links.js';
import { AuditEvent, Client, ClientNote, Contract, Task } from '../models/Admin.js';
import { Meeting, Notification, SupportRequest } from '../models/Desk.js';
import { FileAsset } from '../models/FileAsset.js';
import { Handover } from '../models/Handover.js';
import { Approval } from '../models/Approval.js';
import { Invoice } from '../models/Invoice.js';
import { Quote } from '../models/Quote.js';
import { Retainer } from '../models/Retainer.js';
import { Membership } from '../models/Team.js';
import { CLIENT_SEES, DeliveryItem, isPrivate, Project } from '../models/Work.js';
import { findUserByEmail, hasVerifiedEmail } from './identity.js';
import { moveAgreements } from './legal.js';
import { moveHolds } from './offers.js';
import { moveReferrals } from './referrals.js';
import { notifyStaff } from './push.js';
import { ownInUse } from './orgs.js';
import { invitationsFor } from './teamInvites.js';

/**
 * A client we added ourselves signs up later. If they use the email we have for them, their records move to their account by
 * themselves (claimByEmail). Otherwise they type the project ID we gave them. The ID is random, because whoever has it gets that client's work and invoices; it works for
 * one account only. Staff can also link the two by hand (POST /api/staff/clients/:id/link).
 */
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const newCode = () => { const s = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join(''); return `HK-${s.slice(0, 4)}-${s.slice(4)}`; };

/** What someone typed, as we store it: spaces, dashes, case and the HK are forgiven. Null when it can't be an ID. */
export function readCode(typed: string): string | null {
  const s = typed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const body = s.length === 10 && s.startsWith('HK') ? s.slice(2) : s;
  return body.length === 8 ? `HK-${body.slice(0, 4)}-${body.slice(4)}` : null;
}

/** Gives IDs to projects of clients without an account that have none yet. Pitches are private, so they get one once they start. */
export async function ensureCodes<T extends { id?: string; clerkUserId: string; status: string; code?: string | null }>(projects: T[]): Promise<T[]> {
  await Promise.all(projects.filter((p) => !p.code && !isPrivate(p) && isLocalClient(p.clerkUserId)).map(async (p) => {
    // The filter keeps two requests at once from giving one project two IDs.
    await Project.updateOne({ _id: p.id, code: { $exists: false } }, { $set: { code: newCode() } });
    p.code = (await Project.findById(p.id).select('code').lean())?.code;
  }));
  return projects;
}

/** Moves everything filed under one client id to another. Can be run again: it only changes what still has the old id. */
export async function moveRecords(from: string, to: string): Promise<number> {
  const moved = await Promise.all([
    ...([Project, Invoice, FileAsset, DeliveryItem, Handover, Meeting, SupportRequest, Quote, Notification, Approval] as unknown as import('mongoose').Model<{ clerkUserId: string }>[])
      .map((M) => M.updateMany({ clerkUserId: from }, { $set: { clerkUserId: to } })),
    Notification.updateMany({ accountId: from }, { $set: { accountId: to } }),
    ...([Task, ClientNote, Contract, Retainer, Quote] as unknown as import('mongoose').Model<{ clientId: string }>[])
      .map((M) => M.updateMany({ clientId: from }, { $set: { clientId: to } })),
  ]);
  await Promise.all([moveHolds(from, to), moveReferrals(from, to), moveAgreements(from, to)]);
  return moved.reduce((n, r) => n + r.modifiedCount, 0);
}

const unknown = () => new HttpError(404, 'unknown_project', 'We couldn’t find that project ID. Check it and try again, or email us.');

/** Links the client behind a project ID to an account and moves their records. Every refusal reads the same, so it gives nothing away. */
export async function claimProject(typed: string, account: string) {
  const code = readCode(typed);
  const p = code && await Project.findOne({ code, ...CLIENT_SEES, removedAt: null }).select('name clerkUserId').lean();
  if (!p) throw unknown();
  // Already theirs, perhaps from a try that was cut off: finish moving whatever is left.
  if (p.clerkUserId === account) {
    for (const c of await Client.find({ linkedTo: account }).select('_id').lean()) await moveRecords(`${LOCAL_PREFIX}${String(c._id)}`, account);
    return { project: p, client: null, records: 0 };
  }
  if (!isLocalClient(p.clerkUserId)) throw unknown();
  // Taking the client record first means two people with the same ID can't each get half.
  const client = await Client.findOneAndUpdate(
    { _id: p.clerkUserId.slice(LOCAL_PREFIX.length), $or: [{ linkedTo: { $exists: false } }, { linkedTo: account }] },
    { $set: { linkedTo: account } }, { returnDocument: 'after' });
  if (!client) throw unknown();
  return { project: p, client, records: await moveRecords(p.clerkUserId, account) };
}

export const tellStaffJoined = (name: string, account: string, body: string) => notifyStaff({ title: `${name} joined the portal`, url: `/(app)/client/${account}`, body });

/**
 * Moves a client's records to the account that has the same email. Only an address the account has verified counts, and never
 * for someone on, or invited to, a client's team: their work is that account's. Never throws, so nothing waits on it.
 * `quiet`: a member of staff caused it and sees the result, so they aren't alerted.
 */
export async function claimByEmail(req: Request, account: string, email: string | null | undefined, { quiet = false } = {}): Promise<boolean> {
  try {
    if (!email) return false;
    const waiting = await Client.find({ email: email.toLowerCase(), linkedTo: { $exists: false } }).limit(2).select('name').lean();
    if (!waiting.length || !(await hasVerifiedEmail(account, email))) return false;
    // In someone's organization, or invited to one, and with nothing of their own: the work may be that organization's.
    if ((await Membership.exists({ memberId: account }) || (await invitationsFor(email)).length) && !(await ownInUse(account))) return false;
    if (waiting.length > 1) {
      // Can't tell which is theirs, and guessing could show them someone else's work. Said once per account.
      if (!quiet && !(await AuditEvent.exists({ action: 'client.unclear', entityId: account }))) {
        await audit(req, 'client.unclear', account, `More than one client has the email ${email}, so none was linked`);
        await notifyStaff({ title: `${email} joined the portal`, url: `/(app)/client/${account}`, body: 'More than one of your clients has this email, so nothing was moved. Link the right one from their page.' });
      }
      return false;
    }
    // Taking the record first means two requests at once can't both do it.
    const c = await Client.findOneAndUpdate({ _id: waiting[0]!._id, linkedTo: { $exists: false } }, { $set: { linkedTo: account } }, { returnDocument: 'after' });
    if (!c) return false;
    let records: number;
    try { records = await moveRecords(`${LOCAL_PREFIX}${c.id}`, account); }
    catch (e) { await Client.updateOne({ _id: c._id }, { $unset: { linkedTo: 1 } }); throw e; } // the next visit tries again, and moves what's left
    await audit(req, 'client.link', account, `${c.name} matched to their account by email (${records} records moved)`);
    if (!quiet) await tellStaffJoined(c.name, account, 'They signed up with the email you have for them, so their projects, invoices and files are on their account.');
    return true;
  } catch (e) {
    logger.error({ source: 'claim-by-email', message: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

/** Staff saved a client whose email may already have an account: links the two. The account's id, or null. */
export async function linkExistingAccount(req: Request, email: string | null | undefined): Promise<string | null> {
  if (!email) return null;
  let found: Awaited<ReturnType<typeof findUserByEmail>> = null;
  try { found = await findUserByEmail(email.toLowerCase()); } catch { /* Clerk unreachable: they're matched when they next open the portal */ }
  return found && !found.role && await claimByEmail(req, found.id, email, { quiet: true }) ? found.id : null;
}
