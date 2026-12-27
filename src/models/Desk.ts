import { Schema, model } from 'mongoose';

/** One message in a request's conversation. Staff are shown as "Hectyk"; who wrote it is in the audit log. */
const replySchema = new Schema({
  from: { type: String, enum: ['client', 'team'], required: true },
  name: { type: String, maxlength: 200 }, // the client's name when they wrote it (an account can have several people)
  message: { type: String, required: true, trim: true, maxlength: 5000 },
  at: { type: Date, default: Date.now },
});
export const MAX_REPLIES = 200;

const supportSchema = new Schema(
  {
    ref: { type: String, required: true, unique: true },
    clerkUserId: { type: String, required: true, index: true },
    openedBy: String, // the person who sent it, when that isn't the account owner they're also told about replies
    email: { type: String, required: true }, // read from Clerk on the server, never taken from the request
    subject: { type: String, required: true, trim: true, maxlength: 200 },
    message: { type: String, required: true, trim: true, maxlength: 5000 },
    status: { type: String, enum: ['open', 'resolved'], default: 'open', index: true },
    resolvedAt: Date,
    replies: { type: [replySchema], default: [] },
  },
  { timestamps: true },
);
supportSchema.index({ clerkUserId: 1, createdAt: -1 });
supportSchema.index({ status: 1, createdAt: -1 });
export const SupportRequest = model('SupportRequest', supportSchema);

const notificationSchema = new Schema(
  {
    clerkUserId: { type: String, required: true },
    accountId: String, // the organization it is about, so opening it opens the right one
    title: { type: String, required: true, maxlength: 200 },
    body: { type: String, maxlength: 500 },
    url: { type: String, maxlength: 300 }, // an in-app path such as /portal/invoices/<id>
    readAt: Date,
  },
  { timestamps: true },
);
notificationSchema.index({ clerkUserId: 1, createdAt: -1 });
export const Notification = model('Notification', notificationSchema);

const meetingSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, index: true },
    openedBy: String, // the person who asked for it; not set when we booked it
    email: { type: String, required: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    kind: { type: String, enum: ['video', 'phone', 'in-person'], default: 'video' },
    note: { type: String, trim: true, maxlength: 1000 },
    status: { type: String, enum: ['requested', 'confirmed', 'cancelled'], default: 'requested', index: true },
    startsAt: Date,
    durationMinutes: Number,
    timezone: String,
    link: { type: String, maxlength: 500 }, // the video call (Google Meet, Zoom…), pasted by staff; https only
  },
  { timestamps: true },
);
meetingSchema.index({ clerkUserId: 1, createdAt: -1 });
meetingSchema.index({ status: 1, startsAt: 1 }); // reminders (jobs/meetingReminders.ts)
export const Meeting = model('Meeting', meetingSchema);
