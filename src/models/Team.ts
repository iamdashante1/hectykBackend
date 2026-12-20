import { Schema, model } from 'mongoose';

// A client account is the organisation. A member shares the owner's projects, files, meetings and support. Invoices are
// for the owner, and for members the owner has given invoice access (canBill).
const membershipSchema = new Schema(
  {
    ownerId: { type: String, required: true, index: true }, // the account whose data the member shares
    memberId: { type: String, required: true, unique: true }, // a person can belong to one account at a time
    email: { type: String, required: true, lowercase: true, trim: true },
    canBill: { type: Boolean, default: false }, // may see and pay the account's invoices
  },
  { timestamps: true },
);
export const Membership = model('Membership', membershipSchema);

/**
 * pending: waiting for the invited person to sign in and choose. declined: they said no. blocked: they already have their
 * own projects or invoices, so they can't be moved onto a team. An invitation expires INVITE_DAYS after it was last sent.
 */
const invitationSchema = new Schema(
  {
    ownerId: { type: String, required: true, index: true },
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    invitedBy: { type: String, required: true },
    status: { type: String, enum: ['pending', 'declined', 'blocked'], default: 'pending' },
    expiresAt: Date, // absent on invitations made before expiry existed: createdAt + INVITE_DAYS
    sentAt: Date,
    sends: { type: Number, default: 1 },
    answeredAt: Date, // when the invited person declined, or saw that they can't join
  },
  { timestamps: true },
);
invitationSchema.index({ ownerId: 1, email: 1 }, { unique: true });
export const Invitation = model('Invitation', invitationSchema);

export const MAX_SEATS = 10;
export const INVITE_DAYS = 14;
/** Minimum gap between sends of the same invitation, so Resend can't be used to flood someone's inbox. */
export const RESEND_GAP_MS = 10 * 60_000;

export const inviteExpiry = (i: { expiresAt?: Date | null; createdAt?: Date | null }) =>
  i.expiresAt ?? new Date((i.createdAt ?? new Date()).getTime() + INVITE_DAYS * 86_400_000);
export type InviteState = 'pending' | 'expired' | 'declined' | 'blocked';
export const inviteState = (i: { status?: string | null; expiresAt?: Date | null; createdAt?: Date | null }, now = new Date()): InviteState =>
  i.status === 'declined' || i.status === 'blocked' ? i.status : inviteExpiry(i) < now ? 'expired' : 'pending';
