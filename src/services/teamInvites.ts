import { Invitation, inviteExpiry } from '../models/Team.js';

/** The invitations waiting for the signed-in person's answer, newest first: matched by their Clerk email, never by anything they send. */
export async function invitationsFor(email: string) {
  const now = new Date();
  const found = await Invitation.find({ email: email.toLowerCase(), status: { $in: [null, 'pending'] } }).sort({ createdAt: -1 });
  return found.filter((i) => inviteExpiry(i) >= now);
}
