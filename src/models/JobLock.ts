import { Schema, model } from 'mongoose';

// One row per background job. `lockedUntil` is a lease (so only one instance runs a job at a time, and a crashed runner's
// lease simply expires); `nextRunAt` spaces runs out across all instances.
const jobLockSchema = new Schema(
  {
    _id: { type: String, required: true }, // the job name
    lockedUntil: { type: Date, default: () => new Date(0) },
    nextRunAt: { type: Date, default: () => new Date(0) },
    owner: String,
    lastRunAt: Date,
    lastError: String,
    lastResult: String,
  },
  { timestamps: true, versionKey: false },
);
export const JobLock = model('JobLock', jobLockSchema);
