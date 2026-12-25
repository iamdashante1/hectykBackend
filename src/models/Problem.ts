import { Schema, model } from 'mongoose';

/** What services/problems.ts remembers, so the same problem doesn't alert again and again. Forgotten after 30 quiet days. */
const problemSchema = new Schema(
  {
    _id: { type: String, required: true }, // the problem, e.g. "Website|TypeError|/pricing", or "hour:<n>" for the hourly limit
    count: { type: Number, default: 0 }, // since the last alert; for an hour, alerts asked for
    alertedAt: Date,
    seenAt: { type: Date, default: Date.now, expires: 30 * 86_400 },
  },
  { versionKey: false },
);
export const Problem = model('Problem', problemSchema);
