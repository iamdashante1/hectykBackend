import { Schema, model } from 'mongoose';

/** A code we emailed someone before something that is hard to undo (services/confirmCodes.ts). Only its hash is kept. */
const confirmCodeSchema = new Schema(
  {
    person: { type: String, required: true },
    action: { type: String, required: true, maxlength: 300 }, // exactly what it allows, e.g. "transfer:<account>:<member>"
    hash: { type: String, required: true },
    tries: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);
confirmCodeSchema.index({ person: 1, action: 1 }, { unique: true });
confirmCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const ConfirmCode = model('ConfirmCode', confirmCodeSchema);
