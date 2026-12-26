import { AuditEvent, Client, DeviceToken } from '../models/Admin.js';
import { Agreement } from '../models/Agreement.js';
import { Notification } from '../models/Desk.js';
import { Invitation, Membership } from '../models/Team.js';
import { Closure } from '../models/Closure.js';
import { OfferHold } from '../models/Offer.js';
import { Testimonial } from '../models/Testimonial.js';
import { Subscriber } from '../models/Subscriber.js';
import { Onboarding, Preference } from '../models/Work.js';

/** Onboarding answers that are ways to reach a person. What the business does stays with the project records. */
const CONTACT_ANSWERS = ['contact', 'email', 'cc', 'meetPlace'];

/**
 * A Clerk account was deleted, by us on day 80 of "Delete my account" (services/closure.ts) or in Clerk itself. Removes what only made sense for that person (team links, invitations they owned,
 * their portal preferences, notifications, phone tokens, unused promos) and how to reach them; their review
 * goes too, as it carries their name on a public page. Keeps business records: projects, invoices, payments,
 * files, meetings and support history stay for the studio's accounts and legal obligations. Idempotent.
 */
export async function forgetUser(clerkUserId: string) {
  const [asMember, asOwner, invites, prefs, notes, devices, letters] = await Promise.all([
    Membership.deleteMany({ memberId: clerkUserId }),
    Membership.deleteMany({ ownerId: clerkUserId }), // their team members go back to their own accounts
    Invitation.deleteMany({ ownerId: clerkUserId }),
    Preference.deleteMany({ clerkUserId }),
    Notification.deleteMany({ clerkUserId }),
    DeviceToken.deleteMany({ clerkUserId }),
    Subscriber.deleteMany({ clerkUserId }),
  ]);
  await Promise.all([
    Onboarding.updateOne({ clerkUserId }, { $unset: Object.fromEntries(CONTACT_ANSWERS.flatMap((k) => [[`answers.${k}`, 1], [`details.${k}`, 1]])) }),
    Client.updateMany({ linkedTo: clerkUserId }, { $unset: { email: 1, phone: 1 } }),
    OfferHold.deleteMany({ clerkUserId, usedAt: { $exists: false } }),
    OfferHold.updateMany({ clerkUserId }, { $unset: { email: 1 } }),
    Testimonial.deleteMany({ clerkUserId }),
    Agreement.updateMany({ clerkUserId }, { $unset: { ip: 1, userAgent: 1 } }), // which version, and when, stays as the record
    // They had asked to delete it as well: nothing is left to lock or clear.
    Closure.updateOne({ clerkUserId, state: { $ne: 'cleared' } }, { $set: { state: 'cleared', clearedAt: new Date() } }),
  ]);
  const summary = `memberships ${asMember.deletedCount + asOwner.deletedCount}, invitations ${invites.deletedCount}, preferences ${prefs.deletedCount}, notifications ${notes.deletedCount}, devices ${devices.deletedCount}, newsletter ${letters.deletedCount}`;
  await AuditEvent.create({ actorId: 'clerk', action: 'account.deleted', entity: 'account', entityId: clerkUserId, summary }).catch(() => {});
  return summary;
}

/**
 * Hands a client account to one of its members. Everything the account owns is keyed by the owner's Clerk id, so the
 * business records move to the new owner's id; per-person things (preferences, notifications, phone tokens, audit
 * history) stay with each person. The old owner stays on the team as a member with invoice access.
 * Runs in a transaction where the database supports one (Atlas does); otherwise the steps run in order and the whole
 * move can be re-run safely, because every step only changes rows still carrying the old id.
 */
export async function transferAccount(from: string, to: string, fromEmail: string) {
  const { Project, DeliveryItem, Onboarding, Handover } = { ...(await import('../models/Work.js')), ...(await import('../models/Handover.js')) };
  const { Invoice } = await import('../models/Invoice.js');
  const { FileAsset } = await import('../models/FileAsset.js');
  const { Meeting, SupportRequest } = await import('../models/Desk.js');
  const { Quote } = await import('../models/Quote.js');
  const { Approval } = await import('../models/Approval.js');
  const { Inquiry } = await import('../models/Inquiry.js');
  const { Task, ClientNote, Contract, Client } = await import('../models/Admin.js');
  const { Testimonial } = await import('../models/Testimonial.js');
  const { moveHolds } = await import('./offers.js');
  const { Retainer } = await import('../models/Retainer.js');
  const mongoose = (await import('mongoose')).default;

  const steps = async (session?: import('mongoose').ClientSession) => {
    const o = session ? { session } : {};
    const owned = [Project, DeliveryItem, Handover, Invoice, FileAsset, Meeting, SupportRequest, Quote, Inquiry, Approval] as unknown as import('mongoose').Model<unknown>[];
    for (const M of owned) await M.updateMany({ clerkUserId: from }, { $set: { clerkUserId: to } }, o);
    // One onboarding per account: the member's own unfinished one (from before they joined) gives way to the account's.
    if (await Onboarding.exists({ clerkUserId: from }).session(session ?? null)) {
      await Onboarding.deleteOne({ clerkUserId: to }, o);
      await Onboarding.updateOne({ clerkUserId: from }, { $set: { clerkUserId: to } }, o);
    }
    // One review per account, the same way.
    if (await Testimonial.exists({ clerkUserId: from }).session(session ?? null)) {
      await Testimonial.deleteOne({ clerkUserId: to }, o);
      await Testimonial.updateOne({ clerkUserId: from }, { $set: { clerkUserId: to } }, o);
    }
    await moveHolds(from, to, session);
    for (const M of [Task, ClientNote, Contract, Retainer, Quote] as unknown as import('mongoose').Model<unknown>[]) await M.updateMany({ clientId: from }, { $set: { clientId: to } }, o);
    await Client.updateMany({ linkedTo: from }, { $set: { linkedTo: to } }, o);
    // The team: the new owner stops being a member, everyone else follows the account, the old owner becomes a member.
    await Membership.deleteOne({ memberId: to }, o);
    await Membership.updateMany({ ownerId: from }, { $set: { ownerId: to } }, o);
    await Invitation.updateMany({ ownerId: from }, { $set: { ownerId: to } }, o);
    await Invitation.deleteMany({ ownerId: to, email: fromEmail.toLowerCase() }, o);
    await Membership.updateOne({ memberId: from }, { $set: { ownerId: to, email: fromEmail.toLowerCase(), canBill: true } }, { ...o, upsert: true });
  };

  // Transactions need a replica set or sharded cluster (Atlas is one). Standalone MongoDB (local development, tests)
  // runs the same re-runnable steps without one.
  const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') return steps();
  const session = await mongoose.startSession();
  try { await session.withTransaction(() => steps(session)); } finally { await session.endSession(); }
}
