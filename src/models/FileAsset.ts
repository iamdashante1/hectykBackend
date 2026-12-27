import { Schema, model } from 'mongoose';

// Metadata only. The bytes live in Cloudinary as `authenticated` assets: no public URL exists for them.
const fileSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, index: true }, // the client the file belongs to
    uploadedBy: { type: String, required: true },
    fromClient: Boolean, // someone in the client's organization added it, rather than us
    projectId: { type: String, index: true },
    name: { type: String, required: true, trim: true, maxlength: 200 },
    publicId: { type: String, required: true, unique: true },
    resourceType: { type: String, enum: ['image', 'video', 'raw'], required: true },
    format: String,
    bytes: { type: Number, required: true },
  },
  { timestamps: true },
);
fileSchema.index({ clerkUserId: 1, createdAt: -1 });

export const FileAsset = model('FileAsset', fileSchema);
