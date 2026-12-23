import { Schema, model } from 'mongoose';

/** One row per flag someone has changed. No row means the flag's default (services/flags.ts lists the flags). */
const flagSchema = new Schema(
  {
    _id: { type: String, required: true }, // the flag's key
    on: { type: Boolean, required: true },
    message: String, // shown to people while it is off, in place of the flag's own words
    changedBy: String,
  },
  { timestamps: true, versionKey: false },
);
export const Flag = model('Flag', flagSchema);
