import type { RequestHandler } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import { HttpError } from '../lib/errors.js';
import { isStaff, limitedProjects, ownerOf } from '../lib/access.js';
import { INVITE_DAYS, Invitation, MAX_SEATS, Membership, RESEND_GAP_MS, TeamEvent, inviteExpiry, inviteState } from '../models/Team.js';
import { Meeting, SupportRequest } from '../models/Desk.js';
import { DeliveryItem, Project } from '../models/Work.js';
import { FileAsset } from '../models/FileAsset.js';
import { Invoice } from '../models/Invoice.js';
import { Quote } from '../models/Quote.js';
import { describeUsers, getUserEmail, hasPassword, isOnboarded, passwordMatches, searchUsers } from '../services/identity.js';
import { describeLocalClients, searchLocalClients, withGuides } from '../services/clients.js';
import { Onboarding } from '../models/Work.js';
import { portalLink } from '../lib/links.js';
import { day, notify } from '../services/notify.js';
import { pushNotification } from '../services/push.js';
import { audit } from '../lib/audit.js';
import { requiredVariables } from '../email/templates.js';
import { Testimonial } from '../models/Testimonial.js';
import { Closure } from '../models/Closure.js';
import { Ban } from '../models/Ban.js';
import { banIfKnown, isBannedAccount, isBannedEmail } from '../services/bans.js';
import * as closure from '../services/closure.js';
import { transferAccount } from '../services/accounts.js';
import { canSeeInvoices } from '../middleware/auth.js';
import { teamEvent } from '../services/teamEvents.js';
import { invitationFor } from '../services/teamInvites.js';
import { claimByEmail } from '../services/projectClaims.js';
import { refuseStaff } from '../services/staffAccounts.js';
import { Client } from '../models/Admin.js';

/** Handlers for routes/team.ts (wiring, paths and middleware live there). */

/** What a client account is called in emails: its business name from onboarding, else the owner's name. */
export async function accountName(ownerId: string, ownerName?: string) {
  const onb = await Onboarding.findOne({ clerkUserId: ownerId }).select('answers').lean();
  return (onb?.answers as Record<string, string> | undefined)?.org?.trim() || ownerName || 'their Hectyk account';
}

export const clientOnly = (req: Request) => { if (isStaff(req)) throw new HttpError(403, 'forbidden', 'Teams belong to client accounts'); };

export const ownerOnly = (req: Request) => { clientOnly(req); if (req.principal!.orgRole === 'member') throw new HttpError(403, 'forbidden', 'Only the account owner can do that'); };

/** Invite, resend, cancel invitations and remove plain members: the owner, or a member the owner made a team admin. */
export const manageTeam = (req: Request) => {
  clientOnly(req);
  if (req.principal!.orgRole === 'member' && !req.principal!.teamAdmin) throw new HttpError(403, 'forbidden', 'Only the account owner or a team admin can manage the team');
};
const canManage = (req: Request) => req.principal!.orgRole !== 'member' || !!req.principal!.teamAdmin;

/** What a member row says about access, for the portal and the staff app. */
const access = (m: { canBill?: boolean | null; role?: string | null; allProjects?: boolean | null; projectIds?: string[] | null }) => ({
  canBill: !!m.canBill, role: m.role === 'admin' ? 'admin' as const : 'member' as const,
  allProjects: m.role === 'admin' || m.allProjects !== false, projectIds: (m.projectIds ?? []).map(String),
});

/** Projects or invoices of their own: an account is never handed to them. */
const hasOwnWork = async (id: string) => (await Promise.all([Project.exists({ clerkUserId: id }), Invoice.exists({ clerkUserId: id })])).some(Boolean);
/** Anything of their own that joining a team would hide from them. Finished conversations and past meetings don't count. */
const hasOwnRecords = async (id: string) => (await hasOwnWork(id)) || (await Promise.all([
  Quote.exists({ $or: [{ clerkUserId: id }, { clientId: id, 'versions.sentAt': { $exists: true } }], status: { $in: ['requested', 'proposed', 'accepted'] } }),
  FileAsset.exists({ clerkUserId: id }),
  SupportRequest.exists({ clerkUserId: id, status: 'open' }),
  Meeting.exists({ clerkUserId: id, $or: [{ status: 'requested' }, { status: 'confirmed', startsAt: { $gt: new Date() } }] }),
])).some(Boolean);
const inviteDays = () => new Date(Date.now() + INVITE_DAYS * 86_400_000);
const longDay = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * Who am I, and which account's work do I see? Also tells a person with no team about an invitation waiting for them;
 * they choose to join or not (POST /api/team/invites/:id/accept | decline). Nothing joins on its own.
 */
export const getMe: RequestHandler = async (req, res, next) => {
  try {
    const p = req.principal!;
    if (p.closesAt) return void res.json({ data: { userId: p.clerkUserId, role: p.role, orgRole: p.orgRole, ownerId: ownerOf(req), closesAt: p.closesAt } });
    const suspendedAs = (ban: NonNullable<typeof p.ban>) => ({ userId: p.clerkUserId, role: p.role, orgRole: p.orgRole, ownerId: ownerOf(req), invoices: p.orgRole === 'owner', ban });
    if (p.ban) return void res.json({ data: suspendedAs(p.ban) });
    let invitation: Record<string, unknown> | undefined, matched = false;
    if (p.role === 'client' && p.orgRole === 'owner') {
      const email = await getUserEmail(p.clerkUserId);
      if (await banIfKnown(p.clerkUserId, email)) return void res.json({ data: suspendedAs({ whole: true, reason: (await Ban.findOne({ clerkUserId: p.clerkUserId }).select('reason').lean())?.reason ?? '', since: new Date() }) });
      let invite = email ? await invitationFor(email) : null;
      if (invite && await isBannedAccount(invite.ownerId)) invite = null; // nobody can join it for now
      // Someone we already work with, using the email we have for them: their projects are here before the first screen is.
      matched = await claimByEmail(req, p.clerkUserId, email);
      if (invite) {
        if (invite.status !== 'blocked' && await hasOwnRecords(p.clerkUserId)) {
          invite.status = 'blocked';
          await invite.save();
          await pushNotification(invite.ownerId, { title: `${email} can’t join your team`, body: 'They already have their own work with Hectyk. Invite a different email address for them.', url: '/portal/team' });
        }
        const people = await describeUsers([invite.ownerId, invite.invitedBy]);
        invitation = {
          id: invite.id, organization: await accountName(invite.ownerId, people[invite.ownerId]?.name),
          inviterName: people[invite.invitedBy]?.name || people[invite.invitedBy]?.email || 'The account owner',
          expiresAt: inviteExpiry(invite), blocked: invite.status === 'blocked',
        };
      }
    }
    // Account owners are sent to onboarding until they submit it. Team members and staff never are.
    let onboarding: 'none' | 'started' | 'done' | undefined;
    if (p.role === 'client' && p.orgRole === 'owner') {
      const o = await Onboarding.findOne({ clerkUserId: ownerOf(req) }).select('completedAt').lean();
      onboarding = !o ? 'none' : o.completedAt ? 'done' : 'started';
      // The user's own record can also say it's done (set on submit), e.g. if the database record was removed.
      if (onboarding !== 'done' && await isOnboarded(ownerOf(req))) onboarding = 'done';
      // We were already working with them before they signed up: straight to their projects, no questionnaire.
      if (onboarding !== 'done' && await Client.exists({ linkedTo: ownerOf(req) })) onboarding = 'done';
    }
    res.json({ data: {
      userId: p.clerkUserId, role: p.role, orgRole: p.role === 'client' ? p.orgRole : undefined, ...(p.teamAdmin ? { teamAdmin: true } : {}), ownerId: ownerOf(req), onboarding,
      invoices: p.role !== 'client' || canSeeInvoices(p), ...(invitation ? { invitation } : {}), ...(matched ? { matched } : {}),
    } });
  } catch (e) { next(e); }
};

/** Before asking to delete: what is in the way, the date it would close, and how they confirm it's them. */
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
    const b = z.object({ password: z.string().min(1).max(200).optional(), confirm: z.string().max(20).optional() }).strict().parse(req.body);
    const id = req.principal!.clerkUserId;
    if (await hasPassword(id)) {
      if (!b.password || !(await passwordMatches(id, b.password))) throw new HttpError(422, 'wrong_password', 'That password isn’t right');
    } else if (b.confirm?.trim().toUpperCase() !== 'DELETE') throw new HttpError(422, 'not_confirmed', 'Type DELETE to confirm');
    const c = await closure.schedule(id);
    res.status(201).json({ data: { closesAt: c.closesAt } });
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
    if (req.principal!.orgRole === 'member') throw new HttpError(409, 'invalid_state', 'You are already on a team. Leave it first.');
    const state = inviteState(invite);
    if (state === 'expired') throw new HttpError(410, 'expired', 'This invitation has expired. Ask for a new one.');
    if (state === 'declined') throw new HttpError(409, 'invalid_state', 'You declined this invitation. Ask for a new one.');
    if (state === 'blocked' || await hasOwnRecords(me)) {
      await Invitation.updateOne({ _id: invite._id }, { $set: { status: 'blocked' } });
      throw new HttpError(409, 'has_own_work', 'You already have your own work with Hectyk, so this account can’t join a team.');
    }
    if (await isBannedAccount(invite.ownerId)) throw new HttpError(410, 'expired', 'Nobody can join this account at the moment.');
    if (await Closure.exists({ clerkUserId: invite.ownerId })) throw new HttpError(410, 'expired', 'This account is closing, so nobody can join it.');
    try {
      await Membership.create({ ownerId: invite.ownerId, memberId: me, email });
    } catch (e) {
      // A double click or two tabs: joining the same team twice is fine, joining a second team is not.
      if ((e as { code?: number })?.code !== 11000) throw e;
      if (!(await Membership.exists({ memberId: me, ownerId: invite.ownerId }))) throw new HttpError(409, 'invalid_state', 'You are already on a team. Leave it first.');
    }
    await Invitation.deleteOne({ _id: invite._id });
    const people = await describeUsers([invite.ownerId, me]);
    const org = await accountName(invite.ownerId, people[invite.ownerId]?.name);
    const ownerEmail = people[invite.ownerId]?.email || await getUserEmail(invite.ownerId);
    if (ownerEmail) await notify({
      to: ownerEmail, recipientId: invite.ownerId, template: 'member', dedupeKey: `member-${invite.ownerId}-${me}`,
      data: { member_name: people[me]?.name || email, organization_name: org, event_date: day(new Date()), role: 'Team member', dashboard_url: portalLink('/team'), settings_url: portalLink('/team') },
    });
    await audit(req, 'team.join', invite.ownerId, `${email} joined ${org}`);
    await teamEvent(req, invite.ownerId, { kind: 'join', summary: `${people[me]?.name || email} joined the team`, url: '/portal/team' }, { label: people[me]?.name || email });
    res.json({ data: { ownerId: invite.ownerId, organization: org } });
  } catch (e) { next(e); }
};

export const postInviteDecline: RequestHandler = async (req, res, next) => {
  try {
    const { invite, email } = await myInvitation(req);
    if (invite.answeredAt) return void res.status(204).end();
    const blocked = invite.status === 'blocked';
    await Invitation.updateOne({ _id: invite._id }, { $set: { status: blocked ? 'blocked' : 'declined', answeredAt: new Date() } });
    if (!blocked) await pushNotification(invite.ownerId, { title: `${email} declined your invitation`, url: '/portal/team' });
    await audit(req, 'team.decline', invite.ownerId, `${email} ${blocked ? 'could not join' : 'declined'}`);
    await teamEvent(req, invite.ownerId, { kind: 'decline', summary: blocked ? `${email} couldn’t join (they have their own Hectyk account)` : `${email} declined the invitation` }, { label: email });
    res.status(204).end();
  } catch (e) { next(e); }
};

export const getTeam: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    const owner = ownerOf(req);
    const [members, invites] = await Promise.all([Membership.find({ ownerId: owner }).sort({ createdAt: 1 }).lean(), Invitation.find({ ownerId: owner }).sort({ createdAt: 1 }).lean()]);
    const people = await describeUsers([owner, ...members.map((m) => m.memberId)]);
    const youAreOwner = req.principal!.orgRole !== 'member';
    const manage = canManage(req);
    res.json({ data: {
      owner: { userId: owner, name: people[owner]?.name ?? '', email: people[owner]?.email ?? '' },
      members: members.map((m) => ({ memberId: m.memberId, email: m.email, name: people[m.memberId]?.name ?? '', ...access(m), createdAt: m.createdAt })),
      // The owner and team admins see the invitation list; other members see who is on the team.
      invites: manage ? invites.map((i) => ({ _id: String(i._id), email: i.email, createdAt: i.createdAt, sentAt: i.sentAt ?? i.createdAt, expiresAt: inviteExpiry(i), state: inviteState(i) })) : [],
      seats: { used: members.length + 1, max: MAX_SEATS, held: invites.filter((i) => inviteState(i) === 'pending').length },
      youAreOwner,
      youAreAdmin: !!req.principal!.teamAdmin,
      canManage: manage,
      you: req.principal!.clerkUserId,
    } });
  } catch (e) { next(e); }
};

/** Members plus invitations still waiting for an answer take a seat; declined, blocked and expired ones don't. */
async function seatsTaken(owner: string) {
  const [members, invites] = await Promise.all([Membership.countDocuments({ ownerId: owner }), Invitation.find({ ownerId: owner }).lean()]);
  return 1 + members + invites.filter((i) => inviteState(i) === 'pending').length;
}

async function sendInvite(req: Request, invite: { id: string; email: string; expiresAt?: Date | null; sends?: number | null }, owner: string) {
  const people = await describeUsers([owner, req.principal!.clerkUserId]);
  await notify({
    to: invite.email, template: 'invite', dedupeKey: `invite-${invite.id}-${invite.sends ?? 1}`,
    data: {
      inviter_name: people[req.principal!.clerkUserId]?.name || people[req.principal!.clerkUserId]?.email || 'A colleague',
      organization_name: await accountName(owner, people[owner]?.name), invite_url: portalLink(), role: 'team member',
      expires_on: longDay(inviteExpiry(invite as never)),
      invitee_email: invite.email,
    },
  });
}

export const postTeamInvites: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const { email } = z.object({ email: z.string().trim().toLowerCase().email().max(200) }).parse(req.body);
    const owner = ownerOf(req);
    if (email === (await getUserEmail(owner))?.toLowerCase()) throw new HttpError(422, 'invalid', 'That is your own email address');
    await refuseStaff({ email }, 'That address can’t be added to a team. Use a different one.');
    if (await isBannedEmail(email)) throw new HttpError(409, 'cannot_invite', 'That address can’t be added to a team. Use a different one.');
    if (await Membership.exists({ ownerId: owner, email })) throw new HttpError(409, 'duplicate', 'That person is already on your team');
    if (await seatsTaken(owner) >= MAX_SEATS) throw new HttpError(409, 'seats_full', `A team can have up to ${MAX_SEATS} people`);
    const now = new Date();
    const doc = await Invitation.create({ ownerId: owner, email, invitedBy: req.principal!.clerkUserId, status: 'pending', sentAt: now, expiresAt: inviteDays(), sends: 1 }).catch((e) => {
      if (e?.code === 11000) throw new HttpError(409, 'duplicate', 'That person is already invited. Use Resend on their invitation.');
      throw e;
    });
    await sendInvite(req, doc, owner);
    await audit(req, 'team.invite', owner, `Invited ${email}`);
    await teamEvent(req, owner, { kind: 'invite', summary: `Invited ${email}`, url: '/portal/team' });
    res.status(201).json({ data: doc });
  } catch (e) { next(e); }
};

/** Sends an invitation again with a fresh INVITE_DAYS: for one that expired, was declined, or got lost. */
export const postTeamInvitesResend: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const owner = ownerOf(req);
    const invite = await Invitation.findOne({ _id: req.params.id, ownerId: owner }).catch(() => null);
    if (!invite) throw new HttpError(404, 'not_found', 'Invitation not found');
    if (invite.status === 'blocked') throw new HttpError(409, 'has_own_work', 'They already have their own work with Hectyk. Invite a different email address.');
    if (Date.now() - (invite.sentAt ?? invite.createdAt!).getTime() < RESEND_GAP_MS) throw new HttpError(429, 'too_soon', 'This invitation was sent a few minutes ago. Try again later.');
    if (inviteState(invite) !== 'pending' && await seatsTaken(owner) >= MAX_SEATS) throw new HttpError(409, 'seats_full', `A team can have up to ${MAX_SEATS} people`);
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
async function tellAccess(memberId: string, owner: string, key: string, title: string, note: string) {
  const people = await describeUsers([memberId, owner]);
  const to = people[memberId]?.email || await getUserEmail(memberId);
  // Until the owner approves the access-change design (design system › Emails) and it is pushed, the API's copy of
  // this template is sample text ("You're now an Owner"): send nothing rather than the wrong message.
  if (!to || !requiredVariables('permission').includes('access_title')) return;
  await notify({ to, template: 'permission', dedupeKey: `access-${key}`, data: { organization_name: await accountName(owner, people[owner]?.name), access_title: title, access_note: note, dashboard_url: portalLink() } });
}

export const deleteTeamMembersByMemberId: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const owner = ownerOf(req);
    const memberId = z.string().min(1).max(100).parse(req.params.memberId);
    const target = await Membership.findOne({ memberId, ownerId: owner }).lean();
    if (!target) throw new HttpError(404, 'not_found', 'Team member not found');
    // A team admin removes plain members only: never the owner, another admin, or themselves (that's Leave).
    if (req.principal!.orgRole === 'member') {
      if (memberId === req.principal!.clerkUserId) throw new HttpError(409, 'invalid_state', 'Use Leave team to remove yourself');
      if (target.role === 'admin') throw new HttpError(403, 'forbidden', 'Only the account owner can remove a team admin');
    }
    const doc = await Membership.findOneAndDelete({ memberId, ownerId: owner });
    if (!doc) throw new HttpError(404, 'not_found', 'Team member not found');
    const org = await accountName(owner);
    const by = req.principal!.orgRole === 'member' ? 'A team admin' : 'The account owner';
    await tellAccess(doc.memberId, owner, `removed-${doc.id}`, `You no longer have access to ${org}`, `${by} removed you from the ${org} team on Hectyk. You can still sign in to your own account. If this is a mistake, ask them to invite you again.`);
    await audit(req, 'team.remove', owner, `Removed ${doc.email}`);
    await teamEvent(req, owner, { kind: 'remove', summary: `Removed ${doc.email} from the team`, url: '/portal/team' });
    res.status(204).end();
  } catch (e) { next(e); }
};

const patchMemberSchema = z.object({
  invoices: z.boolean().optional(),
  role: z.enum(['member', 'admin']).optional(),
  allProjects: z.boolean().optional(),
  projectIds: z.array(z.string().regex(/^[a-f0-9]{24}$/i)).max(200).optional(),
}).strict().refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change');

/** Owner: a member's invoice access, role (member or team admin) and which projects they see. Each change is emailed to them. */
export const patchTeamMembersByMemberId: RequestHandler = async (req, res, next) => {
  try {
    ownerOnly(req);
    const b = patchMemberSchema.parse(req.body);
    const owner = ownerOf(req);
    const m = await Membership.findOne({ memberId: req.params.memberId, ownerId: owner });
    if (!m) throw new HttpError(404, 'not_found', 'Team member not found');
    const org = await accountName(owner);
    const changes: { key: string; title: string; note: string; log: string }[] = [];

    if (b.invoices !== undefined && !!m.canBill !== b.invoices) {
      m.canBill = b.invoices;
      changes.push(b.invoices
        ? { key: 'bill-on', title: 'You can now see invoices', note: `You can now view and pay invoices for ${org} in your portal.`, log: `Gave invoice access to ${m.email}` }
        : { key: 'bill-off', title: 'You can no longer see invoices', note: `Invoices and payments for ${org} are no longer shown to you. Everything else on the team is unchanged.`, log: `Took away invoice access from ${m.email}` });
    }
    if (b.role !== undefined && (m.role ?? 'member') !== b.role) {
      m.role = b.role;
      changes.push(b.role === 'admin'
        ? { key: 'admin-on', title: `You’re now a team admin for ${org}`, note: 'You can invite people to the team, resend or cancel invitations, and remove team members. The owner still decides invoice and project access.', log: `Made ${m.email} a team admin` }
        : { key: 'admin-off', title: `You’re no longer a team admin for ${org}`, note: 'You can still see the team’s work, but inviting and removing people is now up to the owner.', log: `${m.email} is no longer a team admin` });
    }
    if (b.allProjects !== undefined || b.projectIds !== undefined) {
      const all = b.allProjects ?? m.allProjects !== false;
      let ids = b.projectIds ?? (m.projectIds ?? []).map(String);
      if (!all) {
        // Only this account's own projects (never a pitch, which the client can't see), whatever the browser sent.
        const found = await Project.find({ _id: { $in: ids }, clerkUserId: owner, status: { $ne: 'pitch' } }).select('_id name').lean();
        if (found.length !== new Set(ids).size) throw new HttpError(422, 'invalid', 'One of those projects isn’t on your account');
        ids = found.map((p) => String(p._id));
      }
      const wasAll = m.allProjects !== false;
      const sameIds = [...(m.projectIds ?? [])].map(String).sort().join(',') === [...ids].sort().join(',');
      if (wasAll !== all || (!all && !sameIds)) {
        m.allProjects = all;
        if (!all) m.set('projectIds', ids);
        const names = all ? [] : (await Project.find({ _id: { $in: ids } }).select('name').lean()).map((p) => p.name);
        changes.push(all
          ? { key: 'projects-all', title: `You can now see every ${org} project`, note: 'All of the team’s projects, files and handovers are now shown in your portal.', log: `${m.email} can see every project` }
          : { key: `projects-${ids.length}`, title: `Your project access for ${org} changed`, note: names.length ? `You can now see: ${names.join(', ')}. Other projects and their files are hidden from you.` : 'No projects are shown to you for now. Ask the account owner if you need access.', log: `${m.email} can see ${names.length ? names.join(', ') : 'no projects'}` });
      }
    }

    if (changes.length) {
      await m.save();
      for (const c of changes) {
        await tellAccess(m.memberId, owner, `${c.key}-${m.id}-${Date.now()}`, c.title, c.note);
        await audit(req, 'team.role', owner, c.log);
        await teamEvent(req, owner, { kind: 'access', summary: c.log, url: '/portal/team' });
      }
    }
    res.json({ data: { memberId: m.memberId, ...access(m) } });
  } catch (e) { next(e); }
};

/** Owner: hand the account to a member. The old owner stays on as a member with invoice access. */
export const postTeamTransfer: RequestHandler = async (req, res, next) => {
  try {
    ownerOnly(req);
    const { memberId } = z.object({ memberId: z.string().min(1).max(100) }).strict().parse(req.body);
    const from = req.principal!.clerkUserId;
    const m = await Membership.findOne({ memberId, ownerId: from });
    if (!m) throw new HttpError(404, 'not_found', 'Team member not found');
    if (await Closure.exists({ clerkUserId: memberId })) throw new HttpError(409, 'closing', 'They are deleting their own login, so the account can’t be moved to them.');
    if (await isBannedAccount(memberId)) throw new HttpError(409, 'suspended', 'Their login is suspended, so the account can’t be moved to them.');
    if (await hasOwnWork(memberId)) throw new HttpError(409, 'has_own_work', 'They have their own projects or invoices, so the account can’t be moved to them.');
    const fromEmail = (await getUserEmail(from)) ?? '';
    if (!fromEmail) throw new HttpError(503, 'unavailable', 'We couldn’t look up your account just now. Try again in a minute.');
    const org = await accountName(from);
    await transferAccount(from, memberId, fromEmail);
    await tellAccess(memberId, memberId, `owner-${from}-${memberId}`, `You’re now the owner of ${org}`, 'You can now see invoices and manage the team. The previous owner stays on the team as a member and can still see invoices.');
    await audit(req, 'team.transfer', memberId, `Moved ${org} from ${from} to ${memberId}`);
    await TeamEvent.updateMany({ ownerId: from }, { $set: { ownerId: memberId } }); // the history moves with the account
    await teamEvent(req, memberId, { kind: 'transfer', summary: `Handed the account to ${m.email}`, url: '/portal/team' });
    res.json({ data: { ownerId: memberId } });
  } catch (e) { next(e); }
};

export const postTeamLeave: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    const doc = await Membership.findOneAndDelete({ memberId: req.principal!.clerkUserId });
    if (!doc) throw new HttpError(409, 'invalid_state', 'You are not on a team');
    await pushNotification(doc.ownerId, { title: `${doc.email} left your team`, url: '/portal/team' });
    await audit(req, 'team.leave', doc.ownerId, `${doc.email} left the team`);
    await teamEvent(req, doc.ownerId, { kind: 'leave', summary: `${doc.email} left the team`, url: '/portal/team' });
    res.status(204).end();
  } catch (e) { next(e); }
};

/** Staff: who is on a client's account. Accepts the owner's id or a member's (then shows the account they belong to). */
export const getStaffClientTeam: RequestHandler = async (req, res, next) => {
  try {
    const id = z.string().min(1).max(100).parse(req.params.clerkUserId);
    const owner = (await Membership.findOne({ memberId: id }).lean())?.ownerId ?? id;
    const [members, invites] = await Promise.all([Membership.find({ ownerId: owner }).sort({ createdAt: 1 }).lean(), Invitation.find({ ownerId: owner }).sort({ createdAt: 1 }).lean()]);
    const people = await describeUsers([owner, ...members.map((m) => m.memberId)]);
    res.json({ data: {
      accountId: owner, organization: await accountName(owner, people[owner]?.name),
      owner: { userId: owner, name: people[owner]?.name ?? '', email: people[owner]?.email ?? '' },
      members: members.map((m) => ({ memberId: m.memberId, email: m.email, name: people[m.memberId]?.name ?? '', ...access(m), joinedAt: m.createdAt })),
      invites: invites.map((i) => ({ email: i.email, state: inviteState(i), expiresAt: inviteExpiry(i) })),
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

/** Team › Activity: who on the account did what, newest first, 50 at a time (?cursor= the last item's createdAt). */
export const getTeamActivity: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    res.json(await activityPage(ownerOf(req), req.query.cursor, limitedProjects(req)));
  } catch (e) { next(e); }
};

/** Staff: the same history for a client's account. A member's id shows the account they belong to. */
export const getStaffClientActivity: RequestHandler = async (req, res, next) => {
  try {
    const id = z.string().min(1).max(100).parse(req.params.clerkUserId);
    const owner = (await Membership.findOne({ memberId: id }).lean())?.ownerId ?? id;
    res.json(await activityPage(owner, req.query.cursor, null));
  } catch (e) { next(e); }
};

export const getStaffClients: RequestHandler = async (req, res, next) => {
  try {
    // Portal accounts (Clerk) plus clients without an account, one list.
    const q = String(req.query.q ?? '').slice(0, 100);
    const [accounts, local] = await Promise.all([searchUsers(q), searchLocalClients(q)]);
    const all = [...await withGuides(accounts), ...local], stopped = new Set(await Ban.distinct('clerkUserId'));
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

export const getStaffQueues: RequestHandler = async (_req, res, next) => {
  try {
    const open: Record<string, unknown> = { $in: ['awaiting_info', 'scheduled', 'in_progress', 'awaiting_approval', 'blocked'] };
    const [meetings, support, draftInvoices, issuedInvoices, openDelivery, activeProjects, retainerDrafts, testimonials, projectAsks] = await Promise.all([
      Meeting.countDocuments({ status: 'requested' }), SupportRequest.countDocuments({ status: 'open' }),
      Invoice.countDocuments({ status: 'draft' }), Invoice.countDocuments({ status: 'issued' }),
      DeliveryItem.countDocuments({ status: open as never }), Project.countDocuments({ status: { $in: ['onboarding', 'design', 'build', 'review'] } }),
      Invoice.countDocuments({ status: 'draft', retainerId: { $type: 'string' } }), // monthly drafts waiting to be issued
      Testimonial.countDocuments({ status: 'pending' }),
      Project.find({ ask: { $exists: true } }).select('name clerkUserId ask').sort({ 'ask.at': 1 }).limit(50).lean(), // clients asking to cancel, pause or resume
    ]);
    res.json({ data: { meetings, support, draftInvoices, issuedInvoices, openDelivery, activeProjects, retainerDrafts, testimonials, projectAsks } });
  } catch (e) { next(e); }
};
