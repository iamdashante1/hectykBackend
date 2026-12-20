import { Schema, model } from 'mongoose';

// What the client sees at the end of a project. Staff write it; the client may only tick their own checklist items.
const itemSchema = new Schema({ title: { type: String, required: true, trim: true, maxlength: 200 }, owner: { type: String, enum: ['team', 'client'], required: true }, done: { type: Boolean, default: false } }, { _id: false });
const guideSchema = new Schema({ title: { type: String, required: true, trim: true, maxlength: 200 }, url: { type: String, required: true, maxlength: 500 } }, { _id: false });

const handoverSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, index: true },
    projectId: { type: String, required: true, unique: true },
    liveUrl: { type: String, maxlength: 300 },
    launchedAt: Date,
    checklist: { type: [itemSchema], default: [] },
    guides: { type: [guideSchema], default: [] },
    maintenanceNote: { type: String, trim: true, maxlength: 1000 },
  },
  { timestamps: true },
);
export const Handover = model('Handover', handoverSchema);
