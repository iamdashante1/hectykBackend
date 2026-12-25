import { type HydratedDocument, type InferSchemaType, Schema, model } from 'mongoose';

/**
 * A client's review of working with us, in their own words. One per account. Nothing is public until staff publish it in the app;
 * changing it takes it off the website until it is approved again. (Design "reviews" are something else: models/Approval.ts.)
 */
export const TESTIMONIAL_STATES = ['pending', 'published', 'declined'] as const;
const testimonialSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, unique: true }, // the account (moves with it)
    rating: { type: Number, required: true, min: 1, max: 5 },
    quote: { type: String, required: true, trim: true, maxlength: 800 },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    role: { type: String, trim: true, maxlength: 80, default: '' },
    company: { type: String, trim: true, maxlength: 120, default: '' },
    status: { type: String, enum: TESTIMONIAL_STATES, default: 'pending' },
    by: { type: String, required: true }, // who wrote it
    agreedAt: { type: Date, required: true }, // when they agreed to these exact words being shown on the website
    version: { type: Number, default: 1 }, // goes up with every change, so staff can only publish the words they read
    decidedAt: Date,
    decidedBy: String,
  },
  { timestamps: true },
);
testimonialSchema.index({ status: 1, updatedAt: -1 });
export type TestimonialDoc = HydratedDocument<InferSchemaType<typeof testimonialSchema>>;
export const Testimonial = model('Testimonial', testimonialSchema);
