import type { RequestHandler } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import { HttpError } from '../lib/errors.js';
import { isStaff, ownerOf } from '../lib/access.js';
import { INVITE_DAYS, Invitation, MAX_SEATS, Membership, RESEND_GAP_MS, inviteExpiry, inviteState } from '../models/Team.js';
import { Meeting, SupportRequest } from '../models/Desk.js';
import { DeliveryItem, Project } from '../models/Work.js';
import { Invoice } from '../models/Invoice.js';
import { describeUsers, getUserEmail, isOnboarded, searchUsers } from '../services/identity.js';
import { describeLocalClients, searchLocalClients } from '../services/clients.js';
import { Onboarding } from '../models/Work.js';
import { portalLink } from '../lib/links.js';
import { day, notify } from '../services/notify.js';
import { pushNotification } from '../services/push.js';
import { audit } from '../lib/audit.js';
import { requiredVariables } from '../email/templates.js';
import { transferAccount } from '../services/accounts.js';
import { canSeeInvoices } from '../middleware/auth.js';

/** Handlers for routes/team.ts (wiring, paths and middleware live there). */

/** What a client account is called in emails: its business name from onboarding, else the owner's name. */
export async function accountName(ownerId: string, ownerName?: string) {
  const onb = await Onboarding.findOne({ clerkUserId: ownerId }).select('answers').lean();
  return (onb?.answers as Record<string, string> | undefined)?.org?.trim() || ownerName || 'their Hectyk account';
}

export const clientOnly = (req: Request) => { if (isStaff(req)) throw new HttpError(403, 'forbidden', 'Teams belong to client accounts'); };

export const ownerOnly = (req: Request) => { clientOnly(req); if (req.principal!.orgRole === 'member') throw new HttpError(403, 'forbidden', 'Only the account owner can manage the team'); };

/** Someone with their own projects or invoices is never moved onto a team, so no one loses data by being invited. */
const hasOwnWork = async (id: string) => (await Promise.all([Project.exists({ clerkUserId: id }), Invoice.exists({ clerkUserId: id })])).some(Boolean);
const inviteDays = () => new Date(Date.now() + INVITE_DAYS * 86_400_000);
const longDay = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The invitation the signed-in person should answer next: matched by their Clerk email, never by anything they send. */
async function invitationFor(email: string) {
  const now = new Date();
  const found = await Invitation.find({ email: email.toLowerCase(), $or: [{ status: { $in: [null, 'pending'] } }, { status: 'blocked', answeredAt: { $exists: false } }] }).sort({ createdAt: -1 });
  return found.find((i) => i.status === 'blocked' || inviteExpiry(i) >= now) ?? null;
}

/**
 * Who am I, and which account's work do I see? Also tells a person with no team about an invitation waiting for them;
 * they choose to join or not (POST /api/team/invites/:id/accept | decline). Nothing joins on its own.
 */
export const getMe: RequestHandler = async (req, res, next) => {
  try {
    const p = req.principal!;
    let invitation: Record<string, unknown> | undefined;
    if (p.role === 'client' && p.orgRole === 'owner') {
      const email = await getUserEmail(p.clerkUserId);
      const invite = email ? await invitationFor(email) : null;
      if (invite) {
        if (invite.status !== 'blocked' && await hasOwnWork(p.clerkUserId)) {
          invite.status = 'blocked';
          await invite.save();
          await pushNotification(invite.ownerId, { title: `${email} can’t join your team`, body: 'They already have their own projects or invoices with Hectyk. Invite a different email address for them.', url: '/portal/team' });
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
    }
    res.json({ data: {
      userId: p.clerkUserId, role: p.role, orgRole: p.role === 'client' ? p.orgRole : undefined, ownerId: ownerOf(req), onboarding,
      invoices: p.role !== 'client' || canSeeInvoices(p), ...(invitation ? { invitation } : {}),
    } });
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
    if (state === 'blocked' || await hasOwnWork(me)) {
      await Invitation.updateOne({ _id: invite._id }, { $set: { status: 'blocked' } });
      throw new HttpError(409, 'has_own_work', 'You already have your own projects or invoices with Hectyk, so this account can’t join a team.');
    }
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
    res.json({ data: {
      owner: { userId: owner, name: people[owner]?.name ?? '', email: people[owner]?.email ?? '' },
      members: members.map((m) => ({ memberId: m.memberId, email: m.email, name: people[m.memberId]?.name ?? '', canBill: !!m.canBill, createdAt: m.createdAt })),
      // Only the owner sees the invitation list; members see who is on the team.
      invites: youAreOwner ? invites.map((i) => ({ _id: String(i._id), email: i.email, createdAt: i.createdAt, sentAt: i.sentAt ?? i.createdAt, expiresAt: inviteExpiry(i), state: inviteState(i) })) : [],
      seats: { used: members.length + 1, max: MAX_SEATS, held: invites.filter((i) => inviteState(i) === 'pending').length },
      youAreOwner,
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
    ownerOnly(req);
    const { email } = z.object({ email: z.string().trim().toLowerCase().email().max(200) }).parse(req.body);
    const owner = ownerOf(req);
    if (email === (await getUserEmail(owner))?.toLowerCase()) throw new HttpError(422, 'invalid', 'That is your own email address');
    if (await Membership.exists({ ownerId: owner, email })) throw new HttpError(409, 'duplicate', 'That person is already on your team');
    if (await seatsTaken(owner) >= MAX_SEATS) throw new HttpError(409, 'seats_full', `A team can have up to ${MAX_SEATS} people`);
    const now = new Date();
    const doc = await Invitation.create({ ownerId: owner, email, invitedBy: req.principal!.clerkUserId, status: 'pending', sentAt: now, expiresAt: inviteDays(), sends: 1 }).catch((e) => {
      if (e?.code === 11000) throw new HttpError(409, 'duplicate', 'That person is already invited. Use Resend on their invitation.');
      throw e;
    });
    await sendInvite(req, doc, owner);
    await audit(req, 'team.invite', owner, `Invited ${email}`);
    res.status(201).json({ data: doc });
  } catch (e) { next(e); }
};

/** Sends an invitation again with a fresh INVITE_DAYS: for one that expired, was declined, or got lost. */
export const postTeamInvitesResend: RequestHandler = async (req, res, next) => {
  try {
    ownerOnly(req);
    const owner = ownerOf(req);
    const invite = await Invitation.findOne({ _id: req.params.id, ownerId: owner }).catch(() => null);
    if (!invite) throw new HttpError(404, 'not_found', 'Invitation not found');
    if (invite.status === 'blocked') throw new HttpError(409, 'has_own_work', 'They already have their own projects or invoices with Hectyk. Invite a different email address.');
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
    ownerOnly(req);
    const doc = await Invitation.findOneAndDelete({ _id: req.params.id, ownerId: ownerOf(req) }).catch(() => null);
    if (!doc) throw new HttpError(404, 'not_found', 'Invitation not found');
    await audit(req, 'team.invite.cancel', ownerOf(req), `Cancelled the invitation to ${doc.email}`);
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
    ownerOnly(req);
    const owner = ownerOf(req);
    const doc = await Membership.findOneAndDelete({ memberId: req.params.memberId, ownerId: owner });
    if (!doc) throw new HttpError(404, 'not_found', 'Team member not found');
    const org = await accountName(owner);
    await tellAccess(doc.memberId, owner, `removed-${doc.id}`, `You no longer have access to ${org}`, `The account owner removed you from the ${org} team on Hectyk. You can still sign in to your own account. If this is a mistake, ask them to invite you again.`);
    await audit(req, 'team.remove', owner, `Removed ${doc.email}`);
    res.status(204).end();
  } catch (e) { next(e); }
};

/** Owner: give or take away a member's invoice access. */
export const patchTeamMembersByMemberId: RequestHandler = async (req, res, next) => {
  try {
    ownerOnly(req);
    const { invoices } = z.object({ invoices: z.boolean() }).strict().parse(req.body);
    const owner = ownerOf(req);
    const before = await Membership.findOneAndUpdate({ memberId: req.params.memberId, ownerId: owner }, { $set: { canBill: invoices } });
    if (!before) throw new HttpError(404, 'not_found', 'Team member not found');
    if (!!before.canBill !== invoices) {
      const org = await accountName(owner);
      await tellAccess(before.memberId, owner, `bill-${before.id}-${invoices}-${Date.now()}`,
        invoices ? 'You can now see invoices' : 'You can no longer see invoices',
        invoices ? `You can now view and pay invoices for ${org} in your portal.` : `Invoices and payments for ${org} are no longer shown to you. Everything else on the team is unchanged.`);
      await audit(req, 'team.role', owner, `${invoices ? 'Gave' : 'Took away'} invoice access for ${before.email}`);
    }
    res.json({ data: { memberId: before.memberId, canBill: invoices } });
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
    if (await hasOwnWork(memberId)) throw new HttpError(409, 'has_own_work', 'They have their own projects or invoices, so the account can’t be moved to them.');
    const fromEmail = (await getUserEmail(from)) ?? '';
    if (!fromEmail) throw new HttpError(503, 'unavailable', 'We couldn’t look up your account just now. Try again in a minute.');
    const org = await accountName(from);
    await transferAccount(from, memberId, fromEmail);
    await tellAccess(memberId, memberId, `owner-${from}-${memberId}`, `You’re now the owner of ${org}`, 'You can now see invoices and manage the team. The previous owner stays on the team as a member and can still see invoices.');
    await audit(req, 'team.transfer', memberId, `Moved ${org} from ${from} to ${memberId}`);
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
      members: members.map((m) => ({ memberId: m.memberId, email: m.email, name: people[m.memberId]?.name ?? '', canBill: !!m.canBill, joinedAt: m.createdAt })),
      invites: invites.map((i) => ({ email: i.email, state: inviteState(i), expiresAt: inviteExpiry(i) })),
    } });
  } catch (e) { next(e); }
};

export const getStaffClients: RequestHandler = async (req, res, next) => {
  try {
    // Portal accounts (Clerk) plus clients without an account, one list.
    const q = String(req.query.q ?? '').slice(0, 100);
    const [accounts, local] = await Promise.all([searchUsers(q), searchLocalClients(q)]);
    res.json({ data: [...accounts, ...local] });
  } catch (e) { next(e); }
};

export const postStaffPeople: RequestHandler = async (req, res, next) => {
  try {
    const { ids } = z.object({ ids: z.array(z.string().max(100)).max(100) }).parse(req.body);
    const [accounts, local] = await Promise.all([describeUsers(ids), describeLocalClients(ids)]);
    res.json({ data: { ...accounts, ...local } });
  } catch (e) { next(e); }
};

export const getStaffQueues: RequestHandler = async (_req, res, next) => {
  try {
    const open: Record<string, unknown> = { $in: ['awaiting_info', 'scheduled', 'in_progress', 'awaiting_approval', 'blocked'] };
    const [meetings, support, draftInvoices, issuedInvoices, openDelivery, activeProjects] = await Promise.all([
      Meeting.countDocuments({ status: 'requested' }), SupportRequest.countDocuments({ status: 'open' }),
      Invoice.countDocuments({ status: 'draft' }), Invoice.countDocuments({ status: 'issued' }),
      DeliveryItem.countDocuments({ status: open as never }), Project.countDocuments({ status: { $ne: 'launched' } }),
    ]);
    res.json({ data: { meetings, support, draftInvoices, issuedInvoices, openDelivery, activeProjects } });
  } catch (e) { next(e); }
};
