import { Schema, model } from 'mongoose';

const subscriberSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 254 },
    // Existing documents have no status: they count as subscribed.
    status: { type: String, enum: ['subscribed', 'unsubscribed'], default: 'subscribed', index: true },
    unsubscribedAt: Date,
    welcomedAt: Date, // when the welcome email was accepted, so it's sent once per subscription
  },
  { timestamps: true },
);
export const Subscriber = model('Subscriber', subscriberSchema);

// One newsletter send. Content is stored as written so the archive shows exactly what went out.
const issueSchema = new Schema(
  {
    subject: { type: String, required: true, trim: true, maxlength: 150 },
    headline: { type: String, required: true, trim: true, maxlength: 150 },
    body: { type: String, required: true, trim: true, maxlength: 10_000 }, // paragraphs separated by blank lines
    ctaLabel: { type: String, trim: true, maxlength: 40 },
    ctaUrl: { type: String, trim: true, maxlength: 500 },
    status: { type: String, enum: ['sending', 'sent', 'failed'], default: 'sending' },
    recipients: { type: Number, default: 0 },
    accepted: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    sentAt: Date,
    createdBy: { type: String, required: true },
  },
  { timestamps: true },
);
export const NewsletterIssue = model('NewsletterIssue', issueSchema);
