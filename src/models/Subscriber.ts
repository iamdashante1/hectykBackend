import { Schema, model } from 'mongoose';

const subscriberSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 254 },
    // Existing documents have no status: they count as subscribed.
    status: { type: String, enum: ['subscribed', 'unsubscribed'], default: 'subscribed', index: true },
    unsubscribedAt: Date,
    stoppedBy: { type: String, enum: ['bounce', 'complaint'] }, // we stopped it: the address doesn't work, or they marked an issue as spam
    // The portal account this is, when there is one: subscribed when the account was made, switched on and off in Settings.
    clerkUserId: { type: String, sparse: true, unique: true },
    welcomedAt: Date, // when the welcome email was accepted, so it's sent once per subscription
  },
  { timestamps: true },
);
export const Subscriber = model('Subscriber', subscriberSchema);

export const NEWSLETTER_HOSTS = ['nimbus', 'noxie', 'yuki', 'plink', 'sol', 'nova', 'zap', 'wisp', 'iris', 'luna'] as const;
/** Who an issue goes to: everyone, people with a portal account, or people who signed up on the website. */
export const AUDIENCES = ['all', 'clients', 'readers'] as const;

// One newsletter issue, from draft to sent. Content is stored as written so the archive shows exactly what went out.
const issueSchema = new Schema(
  {
    // A draft may be missing any of these; sending checks them (schemas/admin.ts issueBody).
    subject: { type: String, default: '', trim: true, maxlength: 150 },
    headline: { type: String, default: '', trim: true, maxlength: 150 },
    body: { type: String, default: '', trim: true, maxlength: 20_000 }, // paragraphs separated by blank lines; "# " a heading, "> " a quote
    preview: { type: String, trim: true, maxlength: 200 },
    host: { type: String, enum: NEWSLETTER_HOSTS }, // unset: the mascots take turns
    hostLine: { type: String, trim: true, maxlength: 600 },
    tipTitle: { type: String, trim: true, maxlength: 120 },
    tipIntro: { type: String, trim: true, maxlength: 400 },
    tipSteps: { type: [String], default: [] },
    question: { type: String, trim: true, maxlength: 200 },
    answer: { type: String, trim: true, maxlength: 4000 },
    links: { type: [new Schema({ title: String, text: String, url: String }, { _id: false })], default: [] },
    ask: { type: String, trim: true, maxlength: 200 },
    ps: { type: String, trim: true, maxlength: 400 },
    audience: { type: String, enum: AUDIENCES, default: 'all' },
    number: Number, // given when it is sent
    sendAt: Date, // when a scheduled issue goes out
    cursor: String, // the last subscriber handled, so an interrupted send carries on instead of starting over
    notifiedAt: Date, // when the portal's notification bells were told
    ctaLabel: { type: String, trim: true, maxlength: 40 },
    ctaUrl: { type: String, trim: true, maxlength: 500 },
    status: { type: String, enum: ['draft', 'scheduled', 'sending', 'sent', 'failed'], default: 'draft', index: true },
    recipients: { type: Number, default: 0 },
    accepted: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    // From Resend's delivery events, so they keep growing for a while after sending.
    delivered: { type: Number, default: 0 },
    bounced: { type: Number, default: 0 },
    complained: { type: Number, default: 0 },
    sentAt: Date,
    createdBy: { type: String, required: true },
  },
  { timestamps: true },
);
export const NewsletterIssue = model('NewsletterIssue', issueSchema);
