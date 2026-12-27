import { Contract, Task } from '../models/Admin.js';
import { Approval } from '../models/Approval.js';
import { FileAsset } from '../models/FileAsset.js';
import { Handover } from '../models/Handover.js';
import { Invoice } from '../models/Invoice.js';
import { Quote } from '../models/Quote.js';
import { Retainer } from '../models/Retainer.js';
import { Membership, Organization } from '../models/Team.js';
import { DeliveryItem, Project } from '../models/Work.js';

/**
 * Quotes sent by someone on a client's team used to be filed under that person, and so was the project, invoice and retainer
 * made from them. This moves them to the account (scripts/memberQuotes.ts). Without `save` it only counts. Only what came from
 * a quote sent after they joined is moved: earlier ones are their own, and are listed. Safe to run again.
 */
export async function moveMemberRecords(save: boolean) {
  type Any = import('mongoose').Model<Record<string, unknown>>;
  const moves: { member: string; owner: string; quotes: number; projects: number; invoices: number; retainers: number; other: number }[] = [], before: string[] = [];
  for (const m of await Membership.find().lean()) {
    // From before people could be in several organizations. Someone who is, or has their own, may have sent it for either: left alone.
    if (await Organization.exists({ ownerPerson: m.memberId }) || await Membership.countDocuments({ memberId: m.memberId }) > 1) continue;
    const joined = (m as { createdAt?: Date }).createdAt ?? new Date(0), mine = { clerkUserId: m.memberId };
    // By their id on the work as well: a quote already moved on its own still leads to what was made from it.
    const all = await Quote.find({ clerkUserId: { $in: [m.memberId, m.ownerId] } }).select('number clerkUserId projectId invoiceId createdAt').lean();
    before.push(...all.filter((q) => q.clerkUserId === m.memberId && q.createdAt < joined).map((q) => q.number));
    const quotes = all.filter((q) => q.clerkUserId === m.ownerId || q.createdAt >= joined);
    const ids = quotes.map((q) => String(q._id)), projectIds = quotes.flatMap((q) => (q.projectId ? [String(q.projectId)] : []));
    const retainers = (await Retainer.find({ quoteId: { $in: ids } }).select('_id').lean()).map((r) => String(r._id));
    const work: [keyof (typeof moves)[number], unknown, Record<string, unknown>, 'clerkUserId' | 'clientId'][] = [
      // The quote last, so a run cut off part-way still finds the rest.
      ['projects', Project, { ...mine, _id: { $in: projectIds } }, 'clerkUserId'],
      ['invoices', Invoice, { ...mine, $or: [{ _id: { $in: quotes.flatMap((q) => (q.invoiceId ? [q.invoiceId] : [])) } }, { quoteId: { $in: ids } }, { retainerId: { $in: retainers } }] }, 'clerkUserId'],
      ['retainers', Retainer, { clientId: m.memberId, quoteId: { $in: ids } }, 'clientId'],
      ['other', DeliveryItem, { ...mine, quoteId: { $in: ids } }, 'clerkUserId'],
      ...([Handover, FileAsset, Approval].map((M) => ['other', M, { ...mine, projectId: { $in: projectIds } }, 'clerkUserId'])) as [keyof (typeof moves)[number], unknown, Record<string, unknown>, 'clerkUserId'][],
      ...([Task, Contract].map((M) => ['other', M, { clientId: m.memberId, projectId: { $in: projectIds } }, 'clientId'])) as [keyof (typeof moves)[number], unknown, Record<string, unknown>, 'clientId'][],
      ['quotes', Quote, { ...mine, _id: { $in: ids } }, 'clerkUserId'],
    ];
    const row = { member: m.memberId, owner: m.ownerId, quotes: 0, projects: 0, invoices: 0, retainers: 0, other: 0 };
    for (const [what, M, filter, key] of work) {
      const n = await (M as Any).countDocuments(filter);
      if (what !== 'member' && what !== 'owner') row[what] += n;
      if (save && n) await (M as Any).updateMany(filter, { $set: { [key]: m.ownerId } });
    }
    if (row.quotes + row.projects + row.invoices + row.retainers + row.other) moves.push(row);
  }
  return { moves, before };
}
