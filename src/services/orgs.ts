import { randomBytes } from 'node:crypto';
import { logger } from '../lib/logger.js';
import { isOrgId, ORG_PREFIX } from '../lib/links.js';
import { Meeting, SupportRequest } from '../models/Desk.js';
import { FileAsset } from '../models/FileAsset.js';
import { Invoice } from '../models/Invoice.js';
import { Quote } from '../models/Quote.js';
import { Invitation, Membership, Organization } from '../models/Team.js';
import { Onboarding, Project } from '../models/Work.js';

/**
 * Organizations: whose records are whose, who may see what, and what an organization is called. Everything that needs to know
 * asks here, so the sign-in check (middleware/auth.ts) and the notifications (services/teamNotify.ts) can't disagree.
 */
export const newOrgId = () => `${ORG_PREFIX}${randomBytes(12).toString('hex')}`;

/** The person behind an account id: the owner of an extra organization, otherwise the id itself. */
export async function personOf(account: string): Promise<string> {
  if (!isOrgId(account)) return account;
  return (await Organization.findOne({ accountId: account }).select('ownerPerson').lean())?.ownerPerson ?? account;
}
/** Every account a person owns: their own, and the ones they started. For an organization's id: only that one. */
export async function accountsOf(id: string): Promise<string[]> {
  if (isOrgId(id)) return [id];
  return [id, ...(await Organization.find({ ownerPerson: id, accountId: { $ne: id } }).select('accountId').lean()).map((o) => o.accountId)];
}

/** The name an organization gave itself, if it has. For what is made out to it: invoices and monthly plans. */
export const savedName = async (account: string) => (await Organization.findOne({ accountId: account }).select('name').lean())?.name || undefined;

/** What an organization is called: its saved name, else the business name from onboarding, else the owner's name. */
export async function accountName(account: string, ownerName?: string) {
  const [org, onb] = await Promise.all([Organization.findOne({ accountId: account }).select('name').lean(), Onboarding.findOne({ clerkUserId: account }).select('answers').lean()]);
  return org?.name || (onb?.answers as Record<string, string> | undefined)?.org?.trim() || ownerName || 'their Hectyk account';
}

// ---------- access ----------
interface Member { memberId: string; role?: string | null; canBill?: boolean | null; allProjects?: boolean | null; projectIds?: string[] | null }
interface Department { memberIds?: string[] | null; allProjects?: boolean | null; projectIds?: string[] | null }

export const seesInvoices = (m: Pick<Member, 'role' | 'canBill'>) => m.role === 'billing' || (m.role !== 'viewer' && !!m.canBill);
/** Billing and View only look but don't change anything. */
export const isReadOnly = (role?: string | null) => role === 'billing' || role === 'viewer';
/** The projects a member is limited to, their departments' included. Null: every project. */
export function projectsFor(m: Member, departments: Department[] = []): string[] | null {
  if (m.role === 'admin' || m.allProjects !== false) return null;
  const mine = departments.filter((d) => d.memberIds?.includes(m.memberId));
  if (mine.some((d) => d.allProjects)) return null;
  return [...new Set([...(m.projectIds ?? []), ...mine.flatMap((d) => d.projectIds ?? [])].map(String))];
}
export const departmentsOf = async (account: string) => (await Organization.findOne({ accountId: account }).select('departments').lean())?.departments ?? [];

// ---------- which organization is open ----------
/** Projects or invoices filed under this account. */
const hasWork = async (id: string) => (await Promise.all([Project.exists({ clerkUserId: id }), Invoice.exists({ clerkUserId: id })])).some(Boolean);
/** Anything at all filed under this account. Finished conversations and past meetings don't count. */
export const hasRecords = async (id: string) => (await hasWork(id)) || (await Promise.all([
  Quote.exists({ $or: [{ clerkUserId: id }, { clientId: id, 'versions.sentAt': { $exists: true } }], status: { $in: ['requested', 'proposed', 'accepted'] } }),
  FileAsset.exists({ clerkUserId: id }),
  SupportRequest.exists({ clerkUserId: id, status: 'open' }),
  Meeting.exists({ clerkUserId: id, $or: [{ status: 'requested' }, { status: 'confirmed', startsAt: { $gt: new Date() } }] }),
])).some(Boolean);
/** Whether a person's own account is an organization in its own right, rather than the empty one every login has. */
export const ownInUse = async (person: string) => (await Promise.all([Organization.exists({ accountId: person }), Membership.exists({ ownerId: person }), Invitation.exists({ ownerId: person })])).some(Boolean) || hasRecords(person);
/** Marks a person's own account as an organization, so it stays theirs to open once they are in others too. */
export const keepOwn = (person: string) => Organization.updateOne({ accountId: person }, { $setOnInsert: { ownerPerson: person } }, { upsert: true });

export type Opened = { account: string; member?: Awaited<ReturnType<typeof findMember>> };
const findMember = (person: string, account: string) => Membership.findOne({ memberId: person, ownerId: account }).lean();

/**
 * The organization a request is about. `asked` comes from the browser, so it counts only if the person owns it or is in it;
 * null when they aren't. Without one: their own account if it holds anything, otherwise the first organization they joined.
 */
export async function openOrganization(person: string, asked?: string): Promise<Opened | null> {
  if (asked === person) return { account: person };
  if (asked) {
    if (isOrgId(asked) && await Organization.exists({ accountId: asked, ownerPerson: person })) return { account: asked };
    const member = await findMember(person, asked);
    return member ? { account: asked, member } : null;
  }
  const first = await Membership.findOne({ memberId: person }).sort({ createdAt: 1 }).lean();
  if (first) return (await Organization.exists({ accountId: person })) || (await hasWork(person)) || (await Membership.exists({ ownerId: person })) ? { account: person } : { account: first.ownerId, member: first };
  const other = (await Organization.findOne({ ownerPerson: person }).sort({ createdAt: 1 }).select('accountId').lean())?.accountId;
  return { account: other && other !== person && !(await ownInUse(person)) ? other : person };
}
/** For records filed under a person before they said which organization: the account it belongs to. */
export const homeAccount = async (id: string) => (isOrgId(id) ? id : (await openOrganization(id))!.account);

export interface OrgSummary { id: string; role: 'owner' | 'admin' | 'member' | 'billing' | 'viewer'; ownerPerson: string; name?: string; logoId?: string | null }
/** Every organization a person can open, their own first. `open` is always in the list. */
export async function organizationsOf(person: string, open: string): Promise<OrgSummary[]> {
  const [owned, memberships] = await Promise.all([Organization.find({ ownerPerson: person }).sort({ createdAt: 1 }).lean(), Membership.find({ memberId: person }).sort({ createdAt: 1 }).lean()]);
  const joined = await Organization.find({ accountId: { $in: memberships.map((m) => m.ownerId) } }).lean();
  const own = owned.some((o) => o.accountId === person) || open === person || (!memberships.length && !owned.length) || await ownInUse(person);
  const row = (id: string, role: OrgSummary['role'], o?: { ownerPerson: string; name?: string | null; logoId?: string | null }): OrgSummary => ({ id, role, ownerPerson: o?.ownerPerson ?? id, name: o?.name ?? undefined, logoId: o?.logoId });
  return [
    ...(own ? [row(person, 'owner', owned.find((o) => o.accountId === person))] : []),
    ...owned.filter((o) => o.accountId !== person).map((o) => row(o.accountId, 'owner', o)),
    ...memberships.map((m) => row(m.ownerId, (m.role ?? 'member') as OrgSummary['role'], joined.find((o) => o.accountId === m.ownerId))),
  ];
}

/** Whether someone owns an organization or is in it now. */
export const isIn = async (account: string, person: string) => (await personOf(account)) === person || !!(await Membership.exists({ ownerId: account, memberId: person }));

/** Takes someone out of every department of an organization, when they leave it. */
export const leaveDepartments = (account: string, person: string) => Organization.updateOne({ accountId: account }, { $pull: { 'departments.$[].memberIds': person } });

/**
 * Run at every start, before requests are taken; safe to repeat. People used to be on one team only, held by a unique index
 * that has to go, and people with their own work couldn't join, so their invitations were marked "blocked".
 */
export async function prepareOrganizations() {
  await Membership.createIndexes(); // the new rule first, so there is never a moment without one
  const old = (await Membership.collection.indexes()).find((i) => i.unique && Object.keys(i.key).join() === 'memberId');
  if (old) { await Membership.collection.dropIndex(old.name!); logger.info({ msg: 'organizations: people can now be in several' }); }
  await Invitation.collection.updateMany({ status: 'blocked' }, { $set: { status: 'pending' }, $unset: { answeredAt: '' } });
}
