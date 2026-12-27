import { Schema, model } from 'mongoose';

export const MEMBER_ROLES = ['admin', 'member', 'billing', 'viewer'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

/**
 * A client organization. `accountId` is the id its projects, invoices and files are filed under (lib/links.ts). The record is made
 * when someone fills in the profile, adds a department or starts another organization; an account without one still works, named
 * by services/orgs.ts accountName().
 */
const departmentSchema = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 60 },
  memberIds: { type: [String], default: [] },
  allProjects: { type: Boolean, default: false },
  projectIds: { type: [String], default: [] },
});
const organizationSchema = new Schema(
  {
    accountId: { type: String, required: true, unique: true },
    ownerPerson: { type: String, required: true, index: true }, // the owner's Clerk id
    name: { type: String, trim: true, maxlength: 120 },
    logoId: String, // Cloudinary public id
    industry: { type: String, trim: true, maxlength: 80 },
    website: { type: String, trim: true, maxlength: 300 },
    address: { type: String, trim: true, maxlength: 400 },
    billingName: { type: String, trim: true, maxlength: 120 },
    billingEmail: { type: String, trim: true, lowercase: true, maxlength: 200 }, // also gets the invoice emails
    departments: { type: [departmentSchema], default: [] },
  },
  { timestamps: true },
);
export const Organization = model('Organization', organizationSchema);
export const MAX_DEPARTMENTS = 20;
/** Organizations one person may start, besides their own account. */
export const MAX_ORGS = 10;

// A member shares the organization's projects, files, meetings and support. Invoices are for the owner, members with the billing
// role, and admins and members the owner has given invoice access (canBill).
const membershipSchema = new Schema(
  {
    ownerId: { type: String, required: true, index: true }, // the account whose data the member shares
    memberId: { type: String, required: true }, // a person can be in several organizations: unique per pair, below
    email: { type: String, required: true, lowercase: true, trim: true },
    canBill: { type: Boolean, default: false }, // may see and pay the account's invoices
    role: { type: String, enum: MEMBER_ROLES, default: 'member' }, // what each may do: services/orgs.ts
    allProjects: { type: Boolean, default: true }, // false: only the projects in projectIds (and files they uploaded)
    projectIds: { type: [String], default: [] },
  },
  { timestamps: true },
);
// Its own name: the index it replaces was unique on memberId alone (services/orgs.ts prepareOrganizations drops that one).
membershipSchema.index({ memberId: 1, ownerId: 1 }, { unique: true });
export const Membership = model('Membership', membershipSchema);

/**
 * pending: waiting for the invited person to sign in and choose. declined: they said no. An invitation expires INVITE_DAYS
 * after it was last sent. The access chosen when inviting is applied when they join.
 */
const invitationSchema = new Schema(
  {
    ownerId: { type: String, required: true, index: true },
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    invitedBy: { type: String, required: true },
    status: { type: String, enum: ['pending', 'declined'], default: 'pending' },
    role: { type: String, enum: MEMBER_ROLES, default: 'member' },
    canBill: { type: Boolean, default: false },
    allProjects: { type: Boolean, default: true },
    projectIds: { type: [String], default: [] },
    departmentIds: { type: [String], default: [] },
    expiresAt: Date, // absent on invitations made before expiry existed: createdAt + INVITE_DAYS
    sentAt: Date,
    sends: { type: Number, default: 1 },
    answeredAt: Date, // when the invited person declined
  },
  { timestamps: true },
);
invitationSchema.index({ ownerId: 1, email: 1 }, { unique: true });
export const Invitation = model('Invitation', invitationSchema);

export const MAX_SEATS = 25;
export const INVITE_DAYS = 14;
/** Minimum gap between sends of the same invitation, so Resend can't be used to flood someone's inbox. */
export const RESEND_GAP_MS = 10 * 60_000;

export const inviteExpiry = (i: { expiresAt?: Date | null; createdAt?: Date | null }) =>
  i.expiresAt ?? new Date((i.createdAt ?? new Date()).getTime() + INVITE_DAYS * 86_400_000);
export type InviteState = 'pending' | 'expired' | 'declined';
export const inviteState = (i: { status?: string | null; expiresAt?: Date | null; createdAt?: Date | null }, now = new Date()): InviteState =>
  i.status === 'declined' ? 'declined' : inviteExpiry(i) < now ? 'expired' : 'pending';

/**
 * Who on a client's team did what: joins, leaves, access changes, uploads, meetings, support requests, project requests.
 * Shown on the portal's Organization › Activity tab and to staff. Kept for a year.
 */
export const TEAM_EVENT_KINDS = [
  'invite', 'invite_cancel', 'join', 'decline', 'remove', 'leave', 'access', 'transfer', 'profile', 'department',
  'file', 'meeting', 'meeting_cancel', 'support', 'project_request', 'approval', 'onboarding',
] as const;
const teamEventSchema = new Schema(
  {
    ownerId: { type: String, required: true },
    actorId: String,
    actorLabel: { type: String, maxlength: 200 }, // name or email when it happened
    kind: { type: String, enum: TEAM_EVENT_KINDS, required: true },
    summary: { type: String, required: true, maxlength: 300 },
    projectId: String,
    url: { type: String, maxlength: 300 }, // a portal path, e.g. /portal/files
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
teamEventSchema.index({ ownerId: 1, createdAt: -1 });
teamEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 86_400 });
export const TeamEvent = model('TeamEvent', teamEventSchema);
