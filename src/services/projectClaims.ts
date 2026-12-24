import { randomInt } from 'node:crypto';
import { HttpError } from '../lib/errors.js';
import { isLocalClient, LOCAL_PREFIX } from '../lib/links.js';
import { Client, ClientNote, Contract, Task } from '../models/Admin.js';
import { Meeting, Notification, SupportRequest } from '../models/Desk.js';
import { FileAsset } from '../models/FileAsset.js';
import { Handover } from '../models/Handover.js';
import { Invoice } from '../models/Invoice.js';
import { Quote } from '../models/Quote.js';
import { Retainer } from '../models/Retainer.js';
import { DeliveryItem, Project } from '../models/Work.js';

/**
 * A client we added ourselves signs up later: they type the project ID we gave them and everything filed under their client
 * record moves to their account. The ID is random, because whoever has it gets that client's work and invoices; it works for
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
  await Promise.all(projects.filter((p) => !p.code && p.status !== 'pitch' && isLocalClient(p.clerkUserId)).map(async (p) => {
    // The filter keeps two requests at once from giving one project two IDs.
    await Project.updateOne({ _id: p.id, code: { $exists: false } }, { $set: { code: newCode() } });
    p.code = (await Project.findById(p.id).select('code').lean())?.code;
  }));
  return projects;
}

/** Moves everything filed under one client id to another. Can be run again: it only changes what still has the old id. */
export async function moveRecords(from: string, to: string): Promise<number> {
  const moved = await Promise.all([
    ...([Project, Invoice, FileAsset, DeliveryItem, Handover, Meeting, SupportRequest, Quote, Notification] as unknown as import('mongoose').Model<{ clerkUserId: string }>[])
      .map((M) => M.updateMany({ clerkUserId: from }, { $set: { clerkUserId: to } })),
    ...([Task, ClientNote, Contract, Retainer, Quote] as unknown as import('mongoose').Model<{ clientId: string }>[])
      .map((M) => M.updateMany({ clientId: from }, { $set: { clientId: to } })),
  ]);
  return moved.reduce((n, r) => n + r.modifiedCount, 0);
}

const unknown = () => new HttpError(404, 'unknown_project', 'We couldn’t find that project ID. Check it and try again, or email us.');

/** Links the client behind a project ID to an account and moves their records. Every refusal reads the same, so it gives nothing away. */
export async function claimProject(typed: string, account: string) {
  const code = readCode(typed);
  const p = code && await Project.findOne({ code, status: { $ne: 'pitch' } }).select('name clerkUserId').lean();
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
