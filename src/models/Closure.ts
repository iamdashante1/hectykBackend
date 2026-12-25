import { Schema, model } from 'mongoose';

/**
 * A person asked to delete their account (services/closure.ts). scheduled: they can still keep it. closed: locked for good.
 * cleared: their login and contact details are gone; this record stays, so the old id is never let in again and staff
 * still see a name on what we keep.
 */
export const CLOSURE_STATES = ['scheduled', 'closed', 'cleared'] as const;
const closureSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, unique: true },
    state: { type: String, enum: CLOSURE_STATES, default: 'scheduled' },
    name: { type: String, maxlength: 200, default: '' }, // what staff screens call them once the login is gone
    closesAt: { type: Date, required: true },
    clearsAt: { type: Date, required: true },
    lockedAt: Date, // when Clerk confirmed the ban; until then the job keeps trying (our own lock already holds)
    clearedAt: Date,
  },
  { timestamps: true },
);
closureSchema.index({ state: 1, closesAt: 1 });
export const Closure = model('Closure', closureSchema);
