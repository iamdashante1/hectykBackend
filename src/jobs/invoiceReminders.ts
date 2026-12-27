import { startOfDay } from '../lib/dates.js';
import { portalLink } from '../lib/links.js';
import { Invoice } from '../models/Invoice.js';
import { day, money, notify } from '../services/notify.js';
import { pushNotification } from '../services/push.js';
import { emailTeam, pushToTeam } from '../services/teamNotify.js';
import type { Job } from './runner.js';

const DAY = 864e5;

/**
 * `due-soon` once, within 3 days of the due date (not for an invoice issued less than a day ago: its own email just went);
 * `overdue` once, from the day after the due date. Only issued invoices; one of each per invoice (dedupe keys).
 */
export const invoiceReminders: Job = {
  name: 'invoice-reminders',
  flag: 'invoice-reminders',
  everyMs: 60 * 60_000,
  async run(now) {
    const t = now.getTime(), today = startOfDay(now);
    const [soon, late] = await Promise.all([
      Invoice.find({ status: 'issued', dueDate: { $gte: today, $lte: new Date(t + 3 * DAY) }, issuedAt: { $lte: new Date(t - DAY) } }).limit(500),
      Invoice.find({ status: 'issued', dueDate: { $lt: today, $gte: new Date(t - 60 * DAY) } }).limit(500),
    ]);
    let sent = 0;
    for (const inv of soon) {
      const data = { invoice_number: inv.number, due_date: day(inv.dueDate!), balance: money(inv.total, inv.currency), dashboard_url: portalLink(`/invoices/${inv.id}`, inv.clerkUserId) };
      const r = await notify({ to: inv.clientEmail, recipientId: inv.clerkUserId, template: 'due-soon', dedupeKey: `due-soon-${inv.id}`, data });
      // Members with invoice access get their own copy (each once, by their own dedupe key).
      await emailTeam({ ownerId: inv.clerkUserId, template: 'due-soon', dedupeKey: `due-soon-${inv.id}`, data, billing: true, alreadySent: [inv.clientEmail] });
      if (r.status === 'accepted') sent++;
    }
    for (const inv of late) {
      const data = { invoice_number: inv.number, due_date: day(inv.dueDate!), balance: money(inv.total, inv.currency), dashboard_url: portalLink(`/invoices/${inv.id}`, inv.clerkUserId) };
      const r = await notify({ to: inv.clientEmail, recipientId: inv.clerkUserId, template: 'overdue', dedupeKey: `overdue-${inv.id}`, data });
      await emailTeam({ ownerId: inv.clerkUserId, template: 'overdue', dedupeKey: `overdue-${inv.id}`, data, billing: true, alreadySent: [inv.clientEmail] });
      if (r.status === 'accepted') {
        sent++;
        const note = { title: `Invoice ${inv.number} is past due`, url: `/portal/invoices/${inv.id}` };
        await pushNotification(inv.clerkUserId, note, 'invoices');
        await pushToTeam(inv.clerkUserId, note, 'invoices', { billing: true });
      }
    }
    return soon.length + late.length ? `checked ${soon.length} due soon, ${late.length} overdue; sent ${sent}` : '';
  },
};
