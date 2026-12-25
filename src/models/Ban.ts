import { Schema, model } from 'mongoose';

/**
 * A client we stopped working with (services/bans.ts). One per person, kept until an admin lifts it: that deletes it, and
 * the audit log keeps the history. It holds no name or address, only a keyed fingerprint of the email, so it can outlast a
 * deleted account and still recognise the same address.
 */
const banSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, unique: true }, // or `local_<id>` for a client without an account
    emailHashes: { type: [String], default: [], index: true },
    reason: { type: String, trim: true, maxlength: 500, default: '' }, // shown to them
    note: { type: String, trim: true, maxlength: 2000, default: '' }, // staff only
    by: { type: String, required: true },
    /** Set on another account they opened with a banned address: the ban it came from. Lifted together. */
    root: { type: String, index: true },
  },
  { timestamps: true },
);
export const Ban = model('Ban', banSchema);
