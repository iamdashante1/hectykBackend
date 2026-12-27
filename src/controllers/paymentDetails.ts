import type { RequestHandler } from 'express';
import { z } from 'zod';
import { audit } from '../lib/audit.js';
import { PaymentDetails } from '../models/PaymentDetails.js';
import { listStaff } from '../services/identity.js';
import { notifyPeople } from '../services/push.js';

/**
 * The bank account clients pay into. Admins only. Someone who could change it quietly could take every payment, so each change is on
 * the audit log and told to the other admins; neither says more than the last four digits.
 */
const text = (max: number) => z.string().trim().min(1).max(max);
const body = z.object({
  bank: text(80), branch: z.string().trim().max(80).optional(), accountName: text(120),
  accountNumber: z.string().trim().regex(/^\d[\d -]{2,32}\d$/, 'Use the digits of the account number'), accountType: z.enum(['Savings', 'Chequing']),
}).strict();
type Bank = { bank: string; branch?: string | null; accountName: string; accountNumber: string; accountType: string };
const shown = (d: Bank) => ({ bank: d.bank, branch: d.branch || undefined, accountName: d.accountName, accountNumber: d.accountNumber, accountType: d.accountType });
const LINK = '/(app)/bank';
const otherAdmins = async (who: string) => (await listStaff()).filter((s) => s.role === 'admin' && !s.pending && s.id !== who).map((s) => s.id);
const ending = (n: string) => n.replace(/\D/g, '').slice(-4);

/** For an invoice that is waiting to be paid (controllers/invoices.ts). Null until an admin has set it. */
export async function payTo() {
  const d = await PaymentDetails.findById('bank').lean();
  return d ? shown(d) : null;
}

export const getPaymentDetails: RequestHandler = async (_req, res, next) => {
  try {
    const d = await PaymentDetails.findById('bank').lean();
    res.set('Cache-Control', 'no-store').json({ data: d ? { ...shown(d), updatedAt: d.updatedAt } : null });
  } catch (e) { next(e); }
};

export const putPaymentDetails: RequestHandler = async (req, res, next) => {
  try {
    const b = body.parse(req.body), who = req.principal!.clerkUserId, before = await payTo();
    if (before && JSON.stringify(before) === JSON.stringify(shown(b))) { res.json({ data: before }); return; }
    const others = await otherAdmins(who); // before saving: a change nobody can be told about doesn't happen
    await PaymentDetails.updateOne({ _id: 'bank' }, { $set: { ...b, changedBy: who }, ...(b.branch ? {} : { $unset: { branch: 1 } }) }, { upsert: true, runValidators: true });
    await notifyPeople(others, { title: before ? 'Bank details changed' : 'Bank details added', body: `Clients now pay into ${b.bank}, account ending ${ending(b.accountNumber)}. If this wasn’t expected, check it now.`, url: LINK });
    await audit(req, 'payment_details.update', 'bank', `Bank details ${before ? 'changed' : 'added'}: ${b.bank}, account ending ${ending(b.accountNumber)}`);
    res.json({ data: shown(b) });
  } catch (e) { next(e); }
};

/** Takes them off every unpaid invoice at once, for when something is wrong with them. */
export const deletePaymentDetails: RequestHandler = async (req, res, next) => {
  try {
    const others = await otherAdmins(req.principal!.clerkUserId);
    if ((await PaymentDetails.deleteOne({ _id: 'bank' })).deletedCount) {
      await notifyPeople(others, { title: 'Bank details removed', body: 'Unpaid invoices no longer say where to pay.', url: LINK });
      await audit(req, 'payment_details.delete', 'bank', 'Bank details removed');
    }
    res.status(204).end();
  } catch (e) { next(e); }
};
