import type { RequestHandler } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import { HttpError } from '../lib/errors.js';
import { isStaff, limitedProjects, ownerOf } from '../lib/access.js';
import { INVITE_DAYS, Invitation, MAX_SEATS, MEMBER_ROLES, Membership, Organization, RESEND_GAP_MS, TeamEvent, inviteExpiry, inviteState, type MemberRole } from '../models/Team.js';
import { Meeting, SupportRequest } from '../models/Desk.js';
import { accountName, departmentsOf, homeAccount, keepOwn, leaveDepartments, organizationsOf, ownInUse, personOf, projectsFor, seesInvoices } from '../services/orgs.js';
import { logoUrl, profile } from '../services/orgProfile.js';
import { logger } from '../lib/logger.js';
import { CLIENT_SEES, DeliveryItem, Project } from '../models/Work.js';
import { Invoice } from '../models/Invoice.js';
import { describeUsers, getUserEmail, hasPassword, isOnboarded, passwordMatches, searchUsers } from '../services/identity.js';
import { describeLocalClients, searchLocalClients, withGuides } from '../services/clients.js';
import { Onboarding } from '../models/Work.js';
import { isLocalClient, isOrgId, portalLink } from '../lib/links.js';
import { day, notify } from '../services/notify.js';
import { pushNotification } from '../services/push.js';
import { audit } from '../lib/audit.js';
import { requiredVariables } from '../email/templates.js';
import { Testimonial } from '../models/Testimonial.js';
import { Closure } from '../models/Closure.js';
import { Ban } from '../models/Ban.js';
import { banIfKnown, isBannedAccount, isBannedEmail } from '../services/bans.js';
import * as closure from '../services/closure.js';
import { sendCode, spendCode } from '../services/confirmCodes.js';
import { transferAccount } from '../services/accounts.js';
import { canSeeInvoices } from '../middleware/auth.js';
import { teamEvent } from '../services/teamEvents.js';
import { waitingForApproval } from '../services/legal.js';
import { invitationsFor } from '../services/teamInvites.js';
import { claimByEmail } from '../services/projectClaims.js';
import { refuseStaff } from '../services/staffAccounts.js';
import { Client } from '../models/Admin.js';

/** Handlers for routes/team.ts (wiring, paths and middleware live there). */

export const clientOnly = (req: Request) => { if (isStaff(req)) throw new HttpError(403, 'forbidden', 'Organizations belong to client accounts'); };

export const ownerOnly = (req: Request) => { clientOnly(req); if (req.principal!.orgRole === 'member') throw new HttpError(403, 'forbidden', 'Only the organization’s owner can do that'); };

/** Invite and remove people, the profile and departments: the owner, or an admin. */
export const manageTeam = (req: Request) => {
  clientOnly(req);
  if (req.principal!.orgRole === 'member' && !req.principal!.teamAdmin) throw new HttpError(403, 'forbidden', 'Only the organization’s owner or an admin can do that');
};
export const canManage = (req: Request) => req.principal!.orgRole !== 'member' || !!req.principal!.teamAdmin;

export const ROLE_NAME: Record<MemberRole, string> = { admin: 'Admin', member: 'Member', billing: 'Billing', viewer: 'View only' };
/** What a member row says about access, for the portal and the staff app. `projectIds` are their own; departments add theirs. */
const access = (m: { memberId: string; canBill?: boolean | null; role?: string | null; allProjects?: boolean | null; projectIds?: string[] | null }, departments: { _id: unknown; memberIds: string[] }[] = []) => ({
  canBill: seesInvoices(m), role: (m.role ?? 'member') as MemberRole,
  allProjects: m.role === 'admin' || m.allProjects !== false, projectIds: (m.projectIds ?? []).map(String),
  departmentIds: departments.filter((d) => d.memberIds.includes(m.memberId)).map((d) => String(d._id)),
});
const objectIds = z.array(z.string().regex(/^[a-f0-9]{24}$/i)).max(200);
/** Only the organization's own projects (never a pitch, which the client can't see), whatever the browser sent. */
export async function ownProjects(account: string, ids: string[]) {
  const found = await Project.find({ _id: { $in: ids }, clerkUserId: account, ...CLIENT_SEES }).select('_id').lean();
  if (found.length !== new Set(ids).size) throw new HttpError(422, 'invalid', 'One of those projects isn’t in this organization');
  return found.map((p) => String(p._id));
}
async function ownDepartments(account: string, ids: string[]) {
  const all = await departmentsOf(account);
  if (ids.some((id) => !all.some((d) => String(d._id) === id))) throw new HttpError(422, 'invalid', 'One of those departments isn’t there any more. Refresh and try again.');
  return [...new Set(ids)];
}
/** Puts someone in exactly these departments. */
async function setDepartments(account: string, person: string, ids: string[]) {
  await leaveDepartments(account, person);
  for (const id of ids) await Organization.updateOne({ accountId: account, 'departments._id': id }, { $addToSet: { 'departments.$.memberIds': person } });
}

/** The organizations a person can open, as the portal's switcher lists them. */
async function switcher(person: string, open: string) {
  const list = await organizationsOf(person, open), people = await describeUsers(list.filter((o) => !o.name).map((o) => o.ownerPerson));
  return Promise.all(list.map(async (o) => ({ id: o.id, name: await accountName(o.id, people[o.ownerPerson]?.name), role: o.role, logoUrl: logoUrl(o.logoId) })));
}
const inviteDays = () => new Date(Date.now() + INVITE_DAYS * 86_400_000);
const longDay = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * Who am I, which organization is open, which others can I open, and which invitations are waiting for me? They choose to join
 * or not (POST /api/team/invites/:id/accept | decline). Nothing joins on its own.
 */
export const getMe: RequestHandler = async (req, res, next) => {
  try {
    const p = req.principal!;
    if (p.closesAt) return void res.json({ data: { userId: p.clerkUserId, role: p.role, orgRole: p.orgRole, ownerId: ownerOf(req), closesAt: p.closesAt } });
    const suspendedAs = (ban: NonNullable<typeof p.ban>) => ({ userId: p.clerkUserId, role: p.role, orgRole: p.orgRole, ownerId: ownerOf(req), invoices: p.orgRole === 'owner', ban });
    if (p.ban) return void res.json({ data: { ...suspendedAs(p.ban), organizations: await switcher(p.clerkUserId, ownerOf(req)) } }); // others may still be open to them
    let invitations: Record<string, unknown>[] = [], matched = false;
    if (p.role === 'client') {
      const email = await getUserEmail(p.clerkUserId);
      if (p.orgRole === 'owner') {
        if (await banIfKnown(p.clerkUserId, email)) return void res.json({ data: suspendedAs({ whole: true, reason: (await Ban.findOne({ clerkUserId: p.clerkUserId }).select('reason').lean())?.reason ?? '', since: new Date() }) });
        // Someone we already work with, using the email we have for them: their projects are here before the first screen is.
        matched = await claimByEmail(req, p.clerkUserId, email);
      }
      const waiting = [];
      for (const i of email ? await invitationsFor(email) : []) if (!(await isBannedAccount(i.ownerId))) waiting.push(i); // nobody can join a banned one for now
      const owners = await Promise.all(waiting.map((i) => personOf(i.ownerId)));
      const people = waiting.length ? await describeUsers([...owners, ...waiting.map((i) => i.invitedBy)]) : {};
      invitations = await Promise.all(waiting.map(async (i, n) => ({
        id: i.id, organization: await accountName(i.ownerId, people[owners[n]!]?.name), role: i.role ?? 'member', invoices: seesInvoices(i),
        inviterName: people[i.invitedBy]?.name || people[i.invitedBy]?.email || 'The owner', expiresAt: inviteExpiry(i),
      })));
    }
    // Owners are sent to onboarding until they submit it. Members and staff never are, nor is someone starting another organization.
    let onboarding: 'none' | 'started' | 'done' | undefined;
    if (p.role === 'client' && p.orgRole === 'owner') {
      const o = await Onboarding.findOne({ clerkUserId: ownerOf(req) }).select('completedAt').lean();
      onboarding = isOrgId(ownerOf(req)) ? 'done' : !o ? 'none' : o.completedAt ? 'done' : 'started';
      // The user's own record can also say it's done (set on submit), e.g. if the database record was removed.
      if (onboarding !== 'done' && await isOnboarded(ownerOf(req))) onboarding = 'done';
      // We were already working with them before they signed up: straight to their projects, no questionnaire.
      if (onboarding !== 'done' && await Client.exists({ linkedTo: ownerOf(req) })) onboarding = 'done';
    }
    res.json({ data: {
      userId: p.clerkUserId, role: p.role, orgRole: p.role === 'client' ? p.orgRole : undefined, ...(p.teamAdmin ? { teamAdmin: true } : {}), ...(p.memberRole ? { memberRole: p.memberRole } : {}), ...(p.readOnly ? { readOnly: true } : {}), ownerId: ownerOf(req), onboarding,
      invoices: p.role !== 'client' || canSeeInvoices(p), ...(matched ? { matched } : {}), ...(p.wrongOrg ? { wrongOrg: true } : {}),
      // `invitation` alone is what the portal asked for before people could have several.
      ...(p.role === 'client' ? { organizations: await switcher(p.clerkUserId, ownerOf(req)), invitations } : {}), ...(invitations[0] ? { invitation: invitations[0] } : {}),
    } });
  } catch (e) { next(e); }
};

/** Before asking to delete: what is in the way, the date it would close, and how they confirm it's them. */
/** As typed: spaces are fine. */
const codeField = z.string().max(20).transform((v) => v.replace(/\D/g, '')).optional();

export const getClosure: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    const id = req.principal!.clerkUserId;
    const [open, password] = await Promise.all([closure.blockers(id), hasPassword(id)]);
    res.json({ data: { blockers: open, password, closesAt: req.principal!.closesAt ?? new Date(Date.now() + closure.KEEP_DAYS * 864e5) } });
  } catch (e) { next(e); }
};

export const postClosure: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    const b = z.object({ password: z.string().min(1).max(200).optional(), confirm: z.string().max(20).optional(), code: codeField }).strict().parse(req.body);
    const id = req.principal!.clerkUserId;
    if (await hasPassword(id)) {
      if (!b.password || !(await passwordMatches(id, b.password))) throw new HttpError(422, 'wrong_password', 'That password isn’t right');
    } else if (b.confirm?.trim().toUpperCase() !== 'DELETE') throw new HttpError(422, 'not_confirmed', 'Type DELETE to confirm');
    await closure.refuseIfOpen(id); // before the code, so it isn't used up for nothing
    if (!(await Closure.exists({ clerkUserId: id }))) await spendCode(id, 'close', b.code);
    const c = await closure.schedule(id);
    res.status(201).json({ data: { closesAt: c.closesAt } });
  } catch (e) { next(e); }
};

/** The code that has to be typed to delete the account. */
export const postClosureCode: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    const id = req.principal!.clerkUserId;
    await closure.refuseIfOpen(id);
    res.status(201).json({ data: { sentTo: await sendCode(id, 'close') } });
  } catch (e) { next(e); }
};

/** "Keep my account". Fine to press twice. */
export const deleteClosure: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    await closure.cancel(req.principal!.clerkUserId);
    res.status(204).end();
  } catch (e) { next(e); }
};

/** The invitation addressed to the caller (by their account email), or 404: an id alone never lets anyone join. */
async function myInvitation(req: Request) {
  clientOnly(req);
  const email = (await getUserEmail(req.principal!.clerkUserId))?.toLowerCase();
  const invite = email ? await Invitation.findOne({ _id: req.params.id, email }).catch(() => null) : null;
  if (!invite) throw new HttpError(404, 'not_found', 'Invitation not found');
  return { invite, email: email! };
}

export const postInviteAccept: RequestHandler = async (req, res, next) => {
  try {
    const { invite, email } = await myInvitation(req);
    const me = req.principal!.clerkUserId;
    const state = inviteState(invite);
    if (state === 'expired') throw new HttpError(410, 'expired', 'This invitation has expired. Ask for a new one.');
    if (state === 'declined') throw new HttpError(409, 'invalid_state', 'You declined this invitation. Ask for a new one.');
    const owner = await personOf(invite.ownerId);
    if (owner === me) throw new HttpError(409, 'invalid_state', 'This is your own organization.');
    if (await isBannedAccount(invite.ownerId)) throw new HttpError(410, 'expired', 'Nobody can join this account at the moment.');
    if (await Closure.exists({ clerkUserId: owner })) throw new HttpError(410, 'expired', 'This account is closing, so nobody can join it.');
    if (await ownInUse(me)) await keepOwn(me); // what they already have stays theirs, next to this one
    await Membership.create({ ownerId: invite.ownerId, memberId: me, email, role: invite.role, canBill: invite.canBill, allProjects: invite.allProjects, projectIds: invite.projectIds })
      .catch((e) => { if ((e as { code?: number })?.code !== 11000) throw e; }); // a double click or two tabs: joining twice is fine
    for (const id of invite.departmentIds ?? []) await Organization.updateOne({ accountId: invite.ownerId, 'departments._id': id }, { $addToSet: { 'departments.$.memberIds': me } });
    await Invitation.deleteOne({ _id: invite._id });
    const people = await describeUsers([owner, me]);
    const org = await accountName(invite.ownerId, people[owner]?.name);
    const ownerEmail = people[owner]?.email || await getUserEmail(owner);
    const link = portalLink('/organization', invite.ownerId);
    if (ownerEmail) await notify({
      to: ownerEmail, recipientId: owner, template: 'member', dedupeKey: `member-${invite.ownerId}-${me}`,
      data: { member_name: people[me]?.name || email, organization_name: org, event_date: day(new Date()), role: ROLE_NAME[(invite.role ?? 'member') as MemberRole], dashboard_url: link, settings_url: link },
    });
    await audit(req, 'team.join', invite.ownerId, `${email} joined ${org}`);
    await teamEvent(req, invite.ownerId, { kind: 'join', summary: `${people[me]?.name || email} joined`, url: '/portal/organization' }, { label: people[me]?.name || email });
    res.json({ data: { ownerId: invite.ownerId, organization: org } });
  } catch (e) { next(e); }
};

export const postInviteDecline: RequestHandler = async (req, res, next) => {
  try {
    const { invite, email } = await myInvitation(req);
    if (invite.answeredAt) return void res.status(204).end();
    await Invitation.updateOne({ _id: invite._id }, { $set: { status: 'declined', answeredAt: new Date() } });
    await pushNotification(invite.ownerId, { title: `${email} declined your invitation`, url: '/portal/organization' });
    await audit(req, 'team.decline', invite.ownerId, `${email} declined`);
    await teamEvent(req, invite.ownerId, { kind: 'decline', summary: `${email} declined the invitation` }, { label: email });
    res.status(204).end();
  } catch (e) { next(e); }
};

export const getTeam: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    const account = ownerOf(req), owner = await personOf(account);
    const [members, invites, org] = await Promise.all([Membership.find({ ownerId: account }).sort({ createdAt: 1 }).lean(), Invitation.find({ ownerId: account }).sort({ createdAt: 1 }).lean(), Organization.findOne({ accountId: account }).lean()]);
    const people = await describeUsers([owner, ...members.map((m) => m.memberId)]);
    const manage = canManage(req), departments = org?.departments ?? [], only = limitedProjects(req);
    res.json({ data: {
      organization: { ...profile(org), name: await accountName(account, people[owner]?.name), id: account },
      // Someone limited to some projects sees the departments they are in, without the projects that are hidden from them.
      departments: departments.filter((d) => manage || d.memberIds.includes(req.principal!.clerkUserId)).map((d) => ({
        id: String(d._id), name: d.name, memberIds: d.memberIds, allProjects: !!d.allProjects, projectIds: d.projectIds.filter((id) => !only || only.includes(id)) })),
      owner: { userId: owner, name: people[owner]?.name ?? '', email: people[owner]?.email ?? '' },
      members: members.map((m) => ({ memberId: m.memberId, email: m.email, name: people[m.memberId]?.name ?? '', ...access(m, departments), createdAt: m.createdAt })),
      // The owner and admins see the invitation list; everyone sees who is in the organization.
      invites: manage ? invites.map((i) => ({ _id: String(i._id), email: i.email, role: i.role ?? 'member', createdAt: i.createdAt, sentAt: i.sentAt ?? i.createdAt, expiresAt: inviteExpiry(i), state: inviteState(i) })) : [],
      seats: { used: members.length + 1, max: MAX_SEATS, held: invites.filter((i) => inviteState(i) === 'pending').length },
      youAreOwner: req.principal!.orgRole !== 'member',
      youAreAdmin: !!req.principal!.teamAdmin,
      canManage: manage,
      you: req.principal!.clerkUserId,
    } });
  } catch (e) { next(e); }
};

/** Members plus invitations still waiting for an answer take a seat; declined and expired ones don't. */
async function seatsTaken(owner: string) {
  const [members, invites] = await Promise.all([Membership.countDocuments({ ownerId: owner }), Invitation.find({ ownerId: owner }).lean()]);
  return 1 + members + invites.filter((i) => inviteState(i) === 'pending').length;
}

async function sendInvite(req: Request, invite: { id: string; email: string; role?: string | null; expiresAt?: Date | null; sends?: number | null }, account: string) {
  const owner = await personOf(account), me = req.principal!.clerkUserId, people = await describeUsers([owner, me]);
  await notify({
    to: invite.email, template: 'invite', dedupeKey: `invite-${invite.id}-${invite.sends ?? 1}`,
    data: {
      inviter_name: people[me]?.name || people[me]?.email || 'A colleague',
      organization_name: await accountName(account, people[owner]?.name), invite_url: portalLink(), role: ROLE_NAME[(invite.role ?? 'member') as MemberRole],
      expires_on: longDay(inviteExpiry(invite as never)),
      invitee_email: invite.email,
    },
  });
}

const emailField = z.string().trim().toLowerCase().email().max(200);
const inviteAccess = { role: z.enum(MEMBER_ROLES).default('member'), invoices: z.boolean().default(false), allProjects: z.boolean().default(true), projectIds: objectIds.default([]), departmentIds: objectIds.default([]) };
const inviteBody = z.object({ email: emailField.optional(), emails: z.array(z.string().trim().max(200)).min(1).max(MAX_SEATS).optional(), ...inviteAccess })
  .refine((b) => !!b.email !== !!b.emails, 'Say who to invite');

async function inviteOne(req: Request, account: string, email: string, terms: { role: MemberRole; canBill: boolean; allProjects: boolean; projectIds: string[]; departmentIds: string[] }) {
  if (email === (await getUserEmail(account))?.toLowerCase()) throw new HttpError(422, 'invalid', req.principal!.orgRole === 'member' ? 'That is the owner’s email address' : 'That is your own email address');
  await refuseStaff({ email }, 'That address can’t be added. Use a different one.');
  if (await isBannedEmail(email)) throw new HttpError(409, 'cannot_invite', 'That address can’t be added. Use a different one.');
  if (await Membership.exists({ ownerId: account, email })) throw new HttpError(409, 'duplicate', 'That person is already in this organization');
  if (await seatsTaken(account) >= MAX_SEATS) throw new HttpError(409, 'seats_full', `An organization can have up to ${MAX_SEATS} people`);
  const doc = await Invitation.create({ ownerId: account, email, invitedBy: req.principal!.clerkUserId, status: 'pending', sentAt: new Date(), expiresAt: inviteDays(), sends: 1, ...terms }).catch((e) => {
    if (e?.code === 11000) throw new HttpError(409, 'duplicate', 'That person is already invited. Use Resend on their invitation.');
    throw e;
  });
  await sendInvite(req, doc, account);
  await audit(req, 'team.invite', account, `Invited ${email} (${ROLE_NAME[terms.role]})`);
  await teamEvent(req, account, { kind: 'invite', summary: `Invited ${email} as ${ROLE_NAME[terms.role]}`, url: '/portal/organization' });
  return doc;
}

/** One address (`email`), or several with the same access (`emails`): then each has its own answer, and one that fails doesn't stop the rest. */
export const postTeamInvites: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const b = inviteBody.parse(req.body), account = ownerOf(req);
    // An admin never hands out more than the owner gave them to give.
    if (req.principal!.orgRole === 'member' && (!['member', 'viewer'].includes(b.role) || b.invoices)) throw new HttpError(403, 'forbidden', 'Only the owner can invite an admin or give access to invoices');
    const all = b.role === 'admin' || b.allProjects;
    const terms = {
      role: b.role, canBill: b.invoices && b.role !== 'viewer', allProjects: all,
      projectIds: all ? [] : await ownProjects(account, b.projectIds), departmentIds: await ownDepartments(account, b.departmentIds),
    };
    if (b.email) return void res.status(201).json({ data: await inviteOne(req, account, b.email, terms) });
    const results: { email: string; sent: boolean; message?: string }[] = [];
    for (const typed of new Set(b.emails!.map((e) => e.toLowerCase()))) {
      const email = emailField.safeParse(typed);
      if (!email.success) { results.push({ email: typed, sent: false, message: 'That isn’t an email address' }); continue; }
      try { await inviteOne(req, account, email.data, terms); results.push({ email: email.data, sent: true }); }
      catch (e) {
        if (!(e instanceof HttpError)) logger.error({ source: 'team-invite', message: e instanceof Error ? e.message : String(e) });
        results.push({ email: email.data, sent: false, message: e instanceof HttpError ? e.message : 'We couldn’t invite them just now. Try again.' });
      }
    }
    res.status(201).json({ data: { results } });
  } catch (e) { next(e); }
};

/** Sends an invitation again with a fresh INVITE_DAYS: for one that expired, was declined, or got lost. */
export const postTeamInvitesResend: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const owner = ownerOf(req);
    const invite = await Invitation.findOne({ _id: req.params.id, ownerId: owner }).catch(() => null);
    if (!invite) throw new HttpError(404, 'not_found', 'Invitation not found');
    if (Date.now() - (invite.sentAt ?? invite.createdAt!).getTime() < RESEND_GAP_MS) throw new HttpError(429, 'too_soon', 'This invitation was sent a few minutes ago. Try again later.');
    if (inviteState(invite) !== 'pending' && await seatsTaken(owner) >= MAX_SEATS) throw new HttpError(409, 'seats_full', `An organization can have up to ${MAX_SEATS} people`);
    invite.set({ status: 'pending', answeredAt: undefined, sentAt: new Date(), expiresAt: inviteDays(), sends: (invite.sends ?? 1) + 1 });
    await invite.save();
    await sendInvite(req, invite, owner);
    await audit(req, 'team.invite.resend', owner, `Resent the invitation to ${invite.email}`);
    res.json({ data: invite });
  } catch (e) { next(e); }
};

export const deleteTeamInvitesById: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const doc = await Invitation.findOneAndDelete({ _id: req.params.id, ownerId: ownerOf(req) }).catch(() => null);
    if (!doc) throw new HttpError(404, 'not_found', 'Invitation not found');
    await audit(req, 'team.invite.cancel', ownerOf(req), `Cancelled the invitation to ${doc.email}`);
    await teamEvent(req, ownerOf(req), { kind: 'invite_cancel', summary: `Cancelled the invitation to ${doc.email}` });
    res.status(204).end();
  } catch (e) { next(e); }
};

/** Tells a member their access changed (removed, invoice access, ownership). Always sent: it's about their access. */
async function tellAccess(memberId: string, account: string, key: string, title: string, note: string) {
  const owner = await personOf(account), people = await describeUsers([memberId, owner]);
  const to = people[memberId]?.email || await getUserEmail(memberId);
  // Until the owner approves the access-change design (design system › Emails) and it is pushed, the API's copy of
  // this template is sample text ("You're now an Owner"): send nothing rather than the wrong message.
  if (!to || !requiredVariables('permission').includes('access_title')) return;
  await notify({ to, template: 'permission', dedupeKey: `access-${key}`, data: { organization_name: await accountName(account, people[owner]?.name), access_title: title, access_note: note, dashboard_url: portalLink() } });
}

export const deleteTeamMembersByMemberId: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const owner = ownerOf(req);
    const memberId = z.string().min(1).max(100).parse(req.params.memberId);
    const target = await Membership.findOne({ memberId, ownerId: owner }).lean();
    if (!target) throw new HttpError(404, 'not_found', 'That person isn’t in this organization');
    // An admin removes anyone else: never the owner, another admin, or themselves (that's Leave).
    if (req.principal!.orgRole === 'member') {
      if (memberId === req.principal!.clerkUserId) throw new HttpError(409, 'invalid_state', 'Use Leave to remove yourself');
      if (target.role === 'admin') throw new HttpError(403, 'forbidden', 'Only the owner can remove an admin');
    }
    const doc = await Membership.findOneAndDelete({ memberId, ownerId: owner });
    if (!doc) throw new HttpError(404, 'not_found', 'That person isn’t in this organization');
    const org = await accountName(owner);
    const by = req.principal!.orgRole === 'member' ? 'An admin' : 'The owner';
    await leaveDepartments(owner, memberId);
    await tellAccess(doc.memberId, owner, `removed-${doc.id}`, `You no longer have access to ${org}`, `${by} removed you from ${org} on Hectyk. You can still sign in to your own account. If this is a mistake, ask them to invite you again.`);
    await audit(req, 'team.remove', owner, `Removed ${doc.email}`);
    await teamEvent(req, owner, { kind: 'remove', summary: `Removed ${doc.email}`, url: '/portal/organization' });
    res.status(204).end();
  } catch (e) { next(e); }
};

const patchMemberSchema = z.object({
  invoices: z.boolean().optional(), role: z.enum(MEMBER_ROLES).optional(), allProjects: z.boolean().optional(),
  projectIds: objectIds.optional(), departmentIds: objectIds.optional(),
}).strict().refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change');

const ROLE_NOTE: Record<MemberRole, string> = {
  admin: 'You can work on every project, edit the organization’s profile and departments, and invite and remove people.',
  member: 'You can work on the projects you’re given.',
  billing: 'You can see and pay invoices, and read proposals and contracts. You can look at the rest, but not change it.',
  viewer: 'You can look at the projects you’re given, but not change anything.',
};

/** Owner: a member's role, invoice access, projects and departments. Each change is emailed to them. */
export const patchTeamMembersByMemberId: RequestHandler = async (req, res, next) => {
  try {
    ownerOnly(req);
    const b = patchMemberSchema.parse(req.body), account = ownerOf(req);
    const m = await Membership.findOne({ memberId: req.params.memberId, ownerId: account });
    if (!m) throw new HttpError(404, 'not_found', 'That person isn’t in this organization');
    const org = await accountName(account), before = await departmentsOf(account);
    const changes: { key: string; title: string; note: string; log: string }[] = [];
    const saw = projectsFor(m, before), had = access(m, before).departmentIds;

    if (b.role !== undefined && (m.role ?? 'member') !== b.role) {
      m.role = b.role;
      if (b.role === 'viewer') m.canBill = false; // it comes back only if the owner gives it again
      changes.push({ key: `role-${b.role}`, title: `Your role at ${org} is now ${ROLE_NAME[b.role]}`, note: ROLE_NOTE[b.role], log: `${m.email} is now ${ROLE_NAME[b.role]}` });
    }
    if (b.invoices !== undefined && !!m.canBill !== b.invoices) {
      if (m.role === 'billing' || m.role === 'viewer') throw new HttpError(422, 'invalid', `${ROLE_NAME[m.role]} ${m.role === 'billing' ? 'always includes' : 'never includes'} invoices. Change their role instead.`);
      m.canBill = b.invoices;
      changes.push(b.invoices
        ? { key: 'bill-on', title: 'You can now see invoices', note: `You can now view and pay invoices for ${org} in your portal.`, log: `Gave invoice access to ${m.email}` }
        : { key: 'bill-off', title: 'You can no longer see invoices', note: `Invoices and payments for ${org} are no longer shown to you. Everything else is unchanged.`, log: `Took away invoice access from ${m.email}` });
    }
    if (b.allProjects !== undefined) m.allProjects = b.allProjects;
    if (b.projectIds !== undefined) m.set('projectIds', await ownProjects(account, b.projectIds));
    const departments = b.departmentIds && await ownDepartments(account, b.departmentIds);
    await m.save();
    if (departments && [...departments].sort().join() !== [...had].sort().join()) {
      await setDepartments(account, m.memberId, departments);
      const names = (await departmentsOf(account)).filter((d) => departments.includes(String(d._id))).map((d) => d.name);
      await teamEvent(req, account, { kind: 'access', summary: names.length ? `Put ${m.email} in ${names.join(', ')}` : `Took ${m.email} out of every department`, url: '/portal/organization' });
    }
    const after = await departmentsOf(account), sees = projectsFor(m, after);
    if ((saw === null) !== (sees === null) || (sees && [...sees].sort().join() !== [...saw!].sort().join())) {
      const names = sees ? (await Project.find({ _id: { $in: sees } }).select('name').lean()).map((p) => p.name) : [];
      changes.push(!sees
        ? { key: 'projects-all', title: `You can now see every ${org} project`, note: 'All of its projects, files and handovers are now shown in your portal.', log: `${m.email} can see every project` }
        : { key: `projects-${sees.length}`, title: `Your project access for ${org} changed`, note: names.length ? `You can now see: ${names.join(', ')}. Other projects and their files are hidden from you.` : 'No projects are shown to you for now.', log: `${m.email} can see ${names.length ? names.join(', ') : 'no projects'}`.slice(0, 280) });
    }
    for (const c of changes) {
      await tellAccess(m.memberId, account, `${c.key}-${m.id}-${Date.now()}`, c.title, c.note);
      await audit(req, 'team.role', account, c.log);
      await teamEvent(req, account, { kind: 'access', summary: c.log, url: '/portal/organization' });
    }
    res.json({ data: { memberId: m.memberId, ...access(m, after) } });
  } catch (e) { next(e); }
};

/** Who the organization can be handed to, by whom. Checked before the code is sent and again when it is used. */
async function heir(req: Request, memberId: string) {
  ownerOnly(req);
  const account = ownerOf(req), me = req.principal!.clerkUserId;
  const m = await Membership.findOne({ memberId, ownerId: account });
  if (!m) throw new HttpError(404, 'not_found', 'That person isn’t in this organization');
  if (await Closure.exists({ clerkUserId: memberId })) throw new HttpError(409, 'closing', 'They are deleting their own login, so the organization can’t be moved to them.');
  if (await isBannedAccount(memberId)) throw new HttpError(409, 'suspended', 'Their login is suspended, so the organization can’t be moved to them.');
  return { account, me, m, action: `transfer:${account}:${memberId}` };
}
const memberField = z.string().min(1).max(100);

/** The code the owner has to type to hand the organization over. */
export const postTransferCode: RequestHandler = async (req, res, next) => {
  try {
    const { memberId } = z.object({ memberId: memberField }).strict().parse(req.body);
    const { me, action } = await heir(req, memberId);
    res.status(201).json({ data: { sentTo: await sendCode(me, action) } });
  } catch (e) { next(e); }
};

/** Owner: hand the organization to a member. The old owner stays in it as a member with invoice access. */
export const postTeamTransfer: RequestHandler = async (req, res, next) => {
  try {
    ownerOnly(req);
    const { memberId, code } = z.object({ memberId: memberField, code: codeField }).strict().parse(req.body);
    const { account, me, m, action } = await heir(req, memberId);
    const myEmail = (await getUserEmail(me)) ?? '';
    if (!myEmail) throw new HttpError(503, 'unavailable', 'We couldn’t look up your account just now. Try again in a minute.');
    const org = await accountName(account, (await describeUsers([me]))[me]?.name);
    await spendCode(me, action, code);
    const now = await transferAccount(account, memberId, me, myEmail, org);
    await tellAccess(memberId, now, `owner-${account}-${memberId}-${Date.now()}`, `You’re now the owner of ${org}`, 'You can now see invoices, and decide who is in the organization and what they can do. The previous owner stays as a member and can still see invoices.');
    await audit(req, 'team.transfer', now, `Moved ${org} from ${me} to ${memberId}`);
    await teamEvent(req, now, { kind: 'transfer', summary: `Handed the organization to ${m.email}`, url: '/portal/organization' });
    res.json({ data: { ownerId: now } });
  } catch (e) { next(e); }
};

export const postTeamLeave: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    const account = ownerOf(req), me = req.principal!.clerkUserId;
    const doc = await Membership.findOneAndDelete({ memberId: me, ownerId: account });
    if (!doc) throw new HttpError(409, 'invalid_state', 'You own this organization, so you can’t leave it. Hand it to someone else first.');
    await leaveDepartments(account, me);
    await pushNotification(doc.ownerId, { title: `${doc.email} left your organization`, url: '/portal/organization' });
    await audit(req, 'team.leave', doc.ownerId, `${doc.email} left`);
    await teamEvent(req, doc.ownerId, { kind: 'leave', summary: `${doc.email} left`, url: '/portal/organization' });
    res.status(204).end();
  } catch (e) { next(e); }
};

/** Staff: a client's organization. Accepts its id or its owner's; a member with nothing of their own shows the one they're in. */
export const getStaffClientTeam: RequestHandler = async (req, res, next) => {
  try {
    const id = z.string().min(1).max(100).parse(req.params.clerkUserId);
    const account = await homeAccount(id), owner = await personOf(account);
    const [members, invites, org, others] = await Promise.all([
      Membership.find({ ownerId: account }).sort({ createdAt: 1 }).lean(), Invitation.find({ ownerId: account }).sort({ createdAt: 1 }).lean(),
      Organization.findOne({ accountId: account }).lean(), isLocalClient(id) ? [] : switcher(await personOf(id), account)]);
    const people = await describeUsers([owner, ...members.map((m) => m.memberId)]), departments = org?.departments ?? [];
    const name = await accountName(account, people[owner]?.name);
    res.json({ data: {
      accountId: account, organization: name, profile: { ...profile(org), name },
      departments: departments.map((d) => ({ id: String(d._id), name: d.name, people: d.memberIds.length, allProjects: !!d.allProjects, projects: d.projectIds.length })),
      others: others.filter((o) => o.id !== account),
      owner: { userId: owner, name: people[owner]?.name ?? '', email: people[owner]?.email ?? '' },
      members: members.map((m) => ({ memberId: m.memberId, email: m.email, name: people[m.memberId]?.name ?? '', ...access(m, departments), joinedAt: m.createdAt })),
      invites: invites.map((i) => ({ email: i.email, role: i.role ?? 'member', state: inviteState(i), expiresAt: inviteExpiry(i) })),
    } });
  } catch (e) { next(e); }
};

const PAGE = 50;
async function activityPage(ownerId: string, cursor: unknown, only: string[] | null) {
  const filter: Record<string, unknown> = { ownerId };
  const before = typeof cursor === 'string' ? new Date(cursor) : null;
  if (before && !Number.isNaN(before.getTime())) filter.createdAt = { $lt: before };
  // A member limited to some projects doesn't see what happened on the others.
  if (only) filter.$or = [{ projectId: { $exists: false } }, { projectId: null }, { projectId: { $in: only } }];
  const items = await TeamEvent.find(filter).sort({ createdAt: -1 }).limit(PAGE + 1).lean();
  const page = items.slice(0, PAGE);
  return { data: page, meta: { next: items.length > PAGE ? page[page.length - 1]!.createdAt : null } };
}

/** Organization › Activity: who on the account did what, newest first, 50 at a time (?cursor= the last item's createdAt). */
export const getTeamActivity: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    res.json(await activityPage(ownerOf(req), req.query.cursor, limitedProjects(req)));
  } catch (e) { next(e); }
};

/** Staff: the same history for a client's account. A member with nothing of their own shows the one they're in. */
export const getStaffClientActivity: RequestHandler = async (req, res, next) => {
  try {
    const id = z.string().min(1).max(100).parse(req.params.clerkUserId);
    res.json(await activityPage(await homeAccount(id), req.query.cursor, null));
  } catch (e) { next(e); }
};

export const getStaffClients: RequestHandler = async (req, res, next) => {
  try {
    // Portal accounts (Clerk) plus clients without an account, one list.
    const q = String(req.query.q ?? '').slice(0, 100);
    const [accounts, local, orgs] = await Promise.all([searchUsers(q), searchLocalClients(q), Organization.find({ name: { $exists: true } }).select('accountId ownerPerson name').lean()]);
    // Organizations people started besides their own account are clients too. A search also finds any organization by its name.
    const found = new Set(accounts.map((a) => a.id)), hit = (name?: string | null) => !!name?.toLowerCase().includes(q.trim().toLowerCase());
    const more = orgs.filter((o) => isOrgId(o.accountId) ? !q || hit(o.name) || found.has(o.ownerPerson) : q && hit(o.name) && !found.has(o.accountId)).map((o) => o.accountId);
    const extra: typeof accounts = [];
    for (let i = 0; i < more.length; i += 50) extra.push(...Object.values(await describeUsers(more.slice(i, i + 50))));
    const named = accounts.map((a) => { const o = orgs.find((x) => x.accountId === a.id); return o?.name ? { ...a, company: o.name } : a; });
    const all = [...await withGuides([...named, ...extra]), ...local], stopped = new Set(await Ban.distinct('clerkUserId'));
    res.json({ data: all.map((c) => (stopped.has(c.id) ? { ...c, banned: true } : c)) });
  } catch (e) { next(e); }
};

export const postStaffPeople: RequestHandler = async (req, res, next) => {
  try {
    const { ids } = z.object({ ids: z.array(z.string().max(100)).max(100) }).parse(req.body);
    const [accounts, local] = await Promise.all([describeUsers(ids), describeLocalClients(ids)]);
    res.json({ data: { ...Object.fromEntries((await withGuides(Object.values(accounts))).map((p) => [p.id, p])), ...local } });
  } catch (e) { next(e); }
};

export const getStaffQueues: RequestHandler = async (req, res, next) => {
  try {
    const open: Record<string, unknown> = { $in: ['awaiting_info', 'scheduled', 'in_progress', 'awaiting_approval', 'blocked'] };
    const [meetings, support, draftInvoices, issuedInvoices, openDelivery, activeProjects, retainerDrafts, testimonials, projectAsks, legal] = await Promise.all([
      Meeting.countDocuments({ status: 'requested' }), SupportRequest.countDocuments({ status: 'open' }),
      Invoice.countDocuments({ status: 'draft' }), Invoice.countDocuments({ status: 'issued' }),
      DeliveryItem.countDocuments({ status: open as never }), Project.countDocuments({ status: { $in: ['onboarding', 'design', 'build', 'review'] } }),
      Invoice.countDocuments({ status: 'draft', retainerId: { $type: 'string' } }), // monthly drafts waiting to be issued
      Testimonial.countDocuments({ status: 'pending' }),
      Project.find({ ask: { $exists: true } }).select('name clerkUserId ask').sort({ 'ask.at': 1 }).limit(50).lean(), // clients asking to cancel, pause or resume
      req.principal!.role === 'admin' ? waitingForApproval() : [], // new Terms or Privacy Policy that only an admin can announce
    ]);
    res.json({ data: { meetings, support, draftInvoices, issuedInvoices, openDelivery, activeProjects, retainerDrafts, testimonials, projectAsks, legal } });
  } catch (e) { next(e); }
};
