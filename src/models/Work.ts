import { Schema, model } from 'mongoose';

export const DELIVERY_STATUSES = ['awaiting_info', 'scheduled', 'in_progress', 'awaiting_approval', 'delivered', 'blocked'] as const;

export const PROJECT_STATUSES = ['requested', 'pitch', 'onboarding', 'design', 'build', 'review', 'launched', 'paused', 'declined', 'cancelled'] as const;
export const ASK_KINDS = ['cancel', 'pause', 'resume'] as const;

const milestoneSchema = new Schema({ title: { type: String, required: true, trim: true, maxlength: 200 }, done: { type: Boolean, default: false } }, { _id: false });

const projectSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, index: true }, // the client who owns it
    name: { type: String, required: true, trim: true, maxlength: 200 },
    tierId: { type: String },
    code: { type: String, unique: true, sparse: true }, // project ID for a client without an account (services/projectClaims.ts); staff only
    quoteId: { type: Schema.Types.ObjectId, ref: 'Quote' },
    // requested: a client's own brief from New project, waiting for the team to accept (→ onboarding) or decline.
    status: { type: String, enum: PROJECT_STATUSES, default: 'onboarding' },
    addedFinished: Boolean, // built before we added it here: its launch isn't news, so nothing automatic is sent about it
    milestones: { type: [milestoneSchema], default: [] },
    // The client asked to cancel, pause or resume, and staff haven't answered (controllers/projectAsks.ts). One at a time.
    ask: {
      type: new Schema({ kind: { type: String, enum: ASK_KINDS, required: true }, reason: { type: String, maxlength: 2000 }, at: { type: Date, required: true }, by: { type: String, required: true }, name: { type: String, maxlength: 200 } }),
      default: undefined,
    },
    // The last answer, kept so the client can read why.
    askAnswer: { type: new Schema({ kind: { type: String, enum: ASK_KINDS, required: true }, accepted: { type: Boolean, required: true }, note: { type: String, maxlength: 1000 }, at: { type: Date, required: true } }, { _id: false }), default: undefined },
    pausedFrom: { type: String, enum: PROJECT_STATUSES }, // where Resume goes back to
    cancelledFrom: { type: String, enum: PROJECT_STATUSES }, // 'requested': a brief taken back before any work
    cancelledAt: Date,
    cancelReason: { type: String, maxlength: 2000 },
    // Set when it launches: the portal then asks for a review, twice at most (controllers/testimonials.ts).
    reviewAsk: {
      type: new Schema({ since: { type: Date, required: true }, closed: { type: Number, default: 0 }, closedAt: Date }, { _id: false }),
      default: undefined,
    },
    // The client's brief, when they asked for the project themselves (POST /api/projects/requests).
    brief: {
      type: new Schema({
        type: String, goal: String, needs: [String], site: String, budget: String, timeline: String, deadline: String, refs: String, files: [String],
      }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true },
);
projectSchema.index({ clerkUserId: 1, createdAt: -1 }); // a client's project list
projectSchema.index({ status: 1, createdAt: -1 }); // staff queues by status
export const Project = model('Project', projectSchema);

// A purchased add-on becomes a delivery obligation the team has to work through, not just a line on an invoice.
const deliverySchema = new Schema(
  {
    clerkUserId: { type: String, required: true, index: true },
    quoteId: { type: Schema.Types.ObjectId, ref: 'Quote', required: true },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    addonId: { type: String, required: true },
    name: { type: String, required: true },
    qty: { type: Number, required: true },
    billing: { type: String, enum: ['one-time', 'monthly'], required: true },
    status: { type: String, enum: DELIVERY_STATUSES, default: 'awaiting_info', index: true },
    note: { type: String, trim: true, maxlength: 1000 },
  },
  { timestamps: true },
);
deliverySchema.index({ clerkUserId: 1, createdAt: -1 });
export const DeliveryItem = model('DeliveryItem', deliverySchema);

const onboardingSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, unique: true },
    step: { type: Number, default: 0, min: 0, max: 50 },
    answers: { type: Map, of: String, default: {} },
    // The longer, later questions (brand, features, files...). Editable any time, unlike `answers` which are final once submitted.
    details: { type: Map, of: String, default: {} },
    completedAt: Date,
  },
  { timestamps: true },
);
export const Onboarding = model('Onboarding', onboardingSchema);

/** The ten Nimbus Crew mascots a client can choose as their guide (ids match the website's crew data). */
export const MASCOTS = ['nimbus', 'noxie', 'yuki', 'plink', 'sol', 'nova', 'zap', 'wisp', 'iris', 'luna'] as const;

/** A person's own look and feel for the portal. One record per signed-in user, so team members have theirs too. */
const preferenceSchema = new Schema(
  {
    clerkUserId: { type: String, required: true, unique: true },
    mascot: { type: String, enum: MASCOTS }, // unset until the person chooses a guide
    preferredName: { type: String, trim: true, maxlength: 60, default: '' },
    theme: { type: String, enum: ['light', 'dark', 'system'], default: 'system' },
    motion: { type: String, enum: ['system', 'reduce', 'full'], default: 'system' },
    text: { type: Number, enum: [100, 115, 130], default: 100 },
    contrast: { type: String, enum: ['system', 'more'], default: 'system' },
    links: { type: Boolean, default: false },
    tourDone: { type: Boolean, default: false }, // finished or skipped the dashboard tour, so it doesn't start again
    cookiesSeen: { type: Boolean, default: false }, // has seen the portal's cookie notice
    emails: {
      updates: { type: Boolean, default: true },
      meetings: { type: Boolean, default: true },
      invoices: { type: Boolean, default: true },
    },
    // The same choices for the portal's notification bell (services/push.ts). Money and account-access notices ignore them.
    // The newsletter's email choice isn't here: it is the person's Subscriber record, which the unsubscribe link changes too.
    inbox: {
      updates: { type: Boolean, default: true },
      meetings: { type: Boolean, default: true },
      invoices: { type: Boolean, default: true },
      newsletter: { type: Boolean, default: true },
    },
  },
  { timestamps: true },
);
export const Preference = model('Preference', preferenceSchema);
