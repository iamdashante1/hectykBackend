import { type HydratedDocument, type InferSchemaType, Schema, model } from 'mongoose';

/**
 * One thing a client was asked to approve: a design, or the finished website. An answer is final; another round is another record.
 * withdrawn: staff took the question back. replaced: a newer email asked about the same thing.
 */
const approvalSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    clerkUserId: { type: String, required: true }, // the account it belongs to (moves with it)
    kind: { type: String, enum: ['design-review', 'final-review'], required: true },
    title: { type: String, required: true, maxlength: 200 },
    previewUrl: { type: String, required: true, maxlength: 2000 },
    reviewBy: Date,
    sentTo: { type: String, required: true },
    words: { type: String, required: true }, // fingerprint of the email, so the same one isn't sent twice while it waits
    emailedAt: Date,
    status: { type: String, enum: ['pending', 'approved', 'changes', 'withdrawn', 'replaced'], default: 'pending' },
    answer: { type: { name: String, note: String, at: Date, by: String, ip: String }, _id: false },
    // Only for clients without an account: their private page. Never sent to anyone but by that email.
    tokenHash: { type: String, select: false },
    tokenExpiresAt: { type: Date, select: false },
  },
  { timestamps: true },
);
approvalSchema.index({ clerkUserId: 1, status: 1, createdAt: -1 });
approvalSchema.index({ tokenHash: 1 }, { unique: true, sparse: true });
export type ApprovalDoc = HydratedDocument<InferSchemaType<typeof approvalSchema>>;
export const Approval = model('Approval', approvalSchema);
