import { Schema, model } from 'mongoose';

// Records that exist only for the studio's own admin work (the mobile admin app). Clients never read these.

// ---- tasks, optionally tied to a project milestone; time is tracked as entries ----
const taskSchema = new Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 200 },
    notes: { type: String, trim: true, maxlength: 4000 },
    projectId: { type: String, index: true },
    milestoneIndex: { type: Number, min: 0, max: 49 },
    clientId: { type: String, index: true },
    dueAt: Date,
    doneAt: Date,
    // A running timer is an entry with startedAt and no minutes yet.
    timeEntries: { type: [new Schema({ startedAt: { type: Date, required: true }, minutes: { type: Number, min: 0 } }, { _id: false })], default: [] },
    createdBy: { type: String, required: true },
  },
  { timestamps: true },
);
taskSchema.index({ doneAt: 1, dueAt: 1 });
export const Task = model('Task', taskSchema);

// ---- client notes, call/email/meeting log, and reminders ----
export const NOTE_KINDS = ['note', 'call', 'email', 'meeting'] as const;
const clientNoteSchema = new Schema(
  {
    clientId: { type: String, required: true, index: true },
    kind: { type: String, enum: NOTE_KINDS, default: 'note' },
    body: { type: String, required: true, trim: true, maxlength: 4000 },
    remindAt: Date,
    doneAt: Date, // reminder handled
    remindedAt: Date, // when the reminder was sent to the staff inbox (jobs/noteReminders.ts)
    createdBy: { type: String, required: true },
  },
  { timestamps: true },
);
clientNoteSchema.index({ remindAt: 1, doneAt: 1, remindedAt: 1 });
export const ClientNote = model('ClientNote', clientNoteSchema);

// ---- expenses: money is minor units (cents), like invoices ----
export const EXPENSE_CATEGORIES = ['software', 'hosting', 'contractor', 'equipment', 'marketing', 'travel', 'fees', 'other'] as const;
const expenseSchema = new Schema(
  {
    date: { type: Date, required: true, index: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, default: 'JMD' },
    category: { type: String, enum: EXPENSE_CATEGORIES, default: 'other' },
    vendor: { type: String, trim: true, maxlength: 120 },
    note: { type: String, trim: true, maxlength: 1000 },
    projectId: String,
    fileId: String, // a receipt in FileAsset
    createdBy: { type: String, required: true },
  },
  { timestamps: true },
);
export const Expense = model('Expense', expenseSchema);

// ---- contracts: the PDF is a FileAsset. Signed either on paper (an admin marks it signed) or by the client through a
// single-use link (services/signing.ts): they type their name, and we keep who, when, from where, and the PDF's sha256. ----
export const CONTRACT_STATUSES = ['draft', 'sent', 'signed', 'void'] as const;
const contractSchema = new Schema(
  {
    clientId: { type: String, required: true, index: true },
    projectId: String,
    title: { type: String, required: true, trim: true, maxlength: 200 },
    fileId: String,
    status: { type: String, enum: CONTRACT_STATUSES, default: 'draft', index: true },
    sentAt: Date,
    signedAt: Date,
    // Online signing. Only the token's sha256 is stored; the link itself exists only in the email and the staff response.
    signer: { name: { type: String, trim: true, maxlength: 120 }, email: { type: String, trim: true, lowercase: true, maxlength: 254 } },
    documentHash: String, // sha256 (hex) of the PDF bytes when it was sent; signing is refused if the file changed since
    signTokenHash: { type: String, index: { unique: true, sparse: true } },
    signTokenExpiresAt: Date,
    viewedAt: Date,
    signature: {
      typedName: { type: String, maxlength: 120 },
      ip: String,
      userAgent: { type: String, maxlength: 300 },
      at: Date,
      by: String, // the account, when it was signed in the portal
      documentHash: String,
    },
  },
  { timestamps: true },
);
// The token hash never leaves the server.
contractSchema.set('toJSON', { transform: (_d, r: Record<string, unknown>) => { delete r.signTokenHash; return r; } });
export const Contract = model('Contract', contractSchema);

// ---- audit log: who changed what, written by every staff mutation ----
const auditSchema = new Schema(
  {
    actorId: { type: String, required: true },
    action: { type: String, required: true, maxlength: 60 }, // e.g. "invoice.issue"
    entity: { type: String, required: true, maxlength: 40 }, // e.g. "invoice"
    entityId: { type: String, required: true },
    summary: { type: String, required: true, maxlength: 300 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
auditSchema.index({ entity: 1, entityId: 1, createdAt: -1 });
auditSchema.index({ createdAt: -1 });
export const AuditEvent = model('AuditEvent', auditSchema);

// ---- push: Expo push tokens for the admin app ----
const deviceTokenSchema = new Schema(
  {
    token: { type: String, required: true, unique: true, maxlength: 200 },
    clerkUserId: { type: String, required: true, index: true },
    staff: { type: Boolean, default: false, index: true },
    platform: { type: String, enum: ['ios', 'android'], required: true },
  },
  { timestamps: true },
);
export const DeviceToken = model('DeviceToken', deviceTokenSchema);

// ---- clients without a portal account (pitches, clients while the portal is offline) ----
// Their records use the id "local_<_id>" wherever a Clerk user id would go. Linking to a real account later moves them.
const clientSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    email: { type: String, trim: true, lowercase: true, maxlength: 254 },
    phone: { type: String, trim: true, maxlength: 40 },
    company: { type: String, trim: true, maxlength: 120 },
    notes: { type: String, trim: true, maxlength: 2000 },
    linkedTo: String, // the Clerk user id once linked; the local client then stops appearing in lists
    createdBy: { type: String, required: true },
  },
  { timestamps: true },
);
clientSchema.index({ name: 1 });
clientSchema.index({ email: 1 });
export const Client = model('Client', clientSchema);
