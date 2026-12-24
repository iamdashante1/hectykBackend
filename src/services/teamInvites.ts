import { Invitation, inviteExpiry } from '../models/Team.js';

/** The invitation the signed-in person should answer next: matched by their Clerk email, never by anything they send. */
export async function invitationFor(email: string) {
  const now = new Date();
  const found = await Invitation.find({ email: email.toLowerCase(), $or: [{ status: { $in: [null, 'pending'] } }, { status: 'blocked', answeredAt: { $exists: false } }] }).sort({ createdAt: -1 });
  return found.find((i) => i.status === 'blocked' || inviteExpiry(i) >= now) ?? null;
}
