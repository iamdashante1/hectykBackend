import type { Request, RequestHandler } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { ownerOf } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { HttpError, notFound } from '../lib/errors.js';
import { isOrgId } from '../lib/links.js';
import { Invitation, MAX_DEPARTMENTS, MAX_ORGS, Membership, Organization } from '../models/Team.js';
import { isBannedEmail } from '../services/bans.js';
import { cloudinary, cloudinaryConfigured } from '../services/cloudinary.js';
import { logoFolder, logoUrl, profile } from '../services/orgProfile.js';
import { accountName, hasRecords, keepOwn, newOrgId, ownInUse, personOf } from '../services/orgs.js';
import { teamEvent } from '../services/teamEvents.js';
import { clientOnly, manageTeam, ownerOnly, ownProjects } from './team.js';

/** The organization itself: its profile, logo and departments, and starting or removing one. Routes in routes/team.ts. */
const PAGE = '/portal/organization';
const nameField = z.string().trim().min(2, 'Use at least 2 characters').max(120);
/** The record, made on first use. */
async function record(req: Request) {
  const account = ownerOf(req);
  return (await Organization.findOneAndUpdate({ accountId: account }, { $setOnInsert: { ownerPerson: await personOf(account) } }, { upsert: true, returnDocument: 'after' }))!;
}

const website = z.string().trim().max(300).transform((v) => (v && !/^https?:\/\//i.test(v) ? `https://${v}` : v))
  .refine((v) => { if (!v) return true; try { return new URL(v).hostname.includes('.'); } catch { return false; } }, 'That doesn’t look like a website address');
const profileBody = z.object({
  name: nameField.optional(), industry: z.string().trim().max(80).optional(), website: website.optional(), address: z.string().trim().max(400).optional(),
  billingName: z.string().trim().max(120).optional(), billingEmail: z.union([z.literal(''), z.string().trim().toLowerCase().email('That isn’t an email address').max(200)]).optional(),
}).strict().refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change');

const LABEL: Record<string, string> = { name: 'name', industry: 'industry', website: 'website', address: 'address', billingName: 'billing contact', billingEmail: 'billing email' };
export const patchOrganization: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const b = profileBody.parse(req.body);
    // Invoices go to this address, so it is a money decision: the owner's, or someone who already sees them.
    if ((b.billingEmail !== undefined || b.billingName !== undefined) && req.principal!.orgRole === 'member' && !req.principal!.canBill) throw new HttpError(403, 'forbidden', 'Only the owner, or an admin who can see invoices, can change the billing contact');
    if (b.billingEmail && await isBannedEmail(b.billingEmail)) throw new HttpError(422, 'invalid', 'That address can’t be used. Try a different one.');
    const org = await record(req), changed = Object.entries(b).filter(([k, v]) => v !== undefined && v !== (org.get(k) ?? ''));
    for (const [k, v] of changed) org.set(k, v || undefined);
    await org.save();
    if (changed.length) {
      const what = [...new Set(changed.map(([k]) => LABEL[k]!))].join(', ');
      await audit(req, 'organization.edit', org.accountId, `Changed the ${what}`);
      await teamEvent(req, org.accountId, { kind: 'profile', summary: `Changed the organization’s ${what}`, url: PAGE });
    }
    res.json({ data: { ...profile(org), name: await accountName(org.accountId), id: org.accountId } });
  } catch (e) { next(e); }
};

// ---------- logo: the browser uploads straight to Cloudinary, then says which file it is ----------
const LOGO_BYTES = 2 * 1024 * 1024;
const storage = () => { if (!cloudinaryConfigured) throw new HttpError(503, 'not_configured', 'File storage is not available yet'); };
export const postLogoSign: RequestHandler = (req, res, next) => {
  try {
    manageTeam(req); storage();
    const params = { timestamp: Math.round(Date.now() / 1000), folder: logoFolder(ownerOf(req)), allowed_formats: 'png,jpg,jpeg,webp' };
    res.json({ data: { ...params, signature: cloudinary.utils.api_sign_request(params, env.CLOUDINARY_API_SECRET!), apiKey: env.CLOUDINARY_API_KEY, cloudName: env.CLOUDINARY_CLOUD_NAME, maxBytes: LOGO_BYTES } });
  } catch (e) { next(e); }
};
const drop = (id?: string | null) => (id ? cloudinary.uploader.destroy(id, { resource_type: 'image', invalidate: true }).catch(() => {}) : undefined);
export const putLogo: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req); storage();
    const { publicId } = z.object({ publicId: z.string().max(300) }).strict().parse(req.body);
    if (!publicId.startsWith(`${logoFolder(ownerOf(req))}/`)) throw new HttpError(403, 'forbidden', 'File is outside the permitted folder');
    const file = await cloudinary.api.resource(publicId, { resource_type: 'image' }).catch(() => null);
    if (!file) throw new HttpError(422, 'upload_not_found', 'That upload was not found in storage');
    if (file.bytes > LOGO_BYTES) { await drop(publicId); throw new HttpError(413, 'too_large', 'Use a picture under 2 MB'); }
    const org = await record(req), old = org.logoId;
    org.logoId = publicId; await org.save();
    if (old !== publicId) await drop(old);
    await teamEvent(req, org.accountId, { kind: 'profile', summary: 'Changed the organization’s logo', url: PAGE });
    res.json({ data: { logoUrl: logoUrl(publicId) } });
  } catch (e) { next(e); }
};
export const deleteLogo: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const org = await Organization.findOneAndUpdate({ accountId: ownerOf(req), logoId: { $exists: true } }, { $unset: { logoId: 1 } }).lean();
    if (org) { if (cloudinaryConfigured) await drop(org.logoId); await teamEvent(req, org.accountId, { kind: 'profile', summary: 'Removed the organization’s logo', url: PAGE }); }
    res.status(204).end();
  } catch (e) { next(e); }
};

// ---------- departments ----------
const ids = z.array(z.string().min(1).max(100)).max(200);
const departmentBody = z.object({ name: z.string().trim().min(1, 'Give it a name').max(60), memberIds: ids, allProjects: z.boolean(), projectIds: z.array(z.string().regex(/^[a-f0-9]{24}$/i)).max(200) }).strict();
/** Only people in this organization, and only its projects, whatever the browser sent. */
async function checked(account: string, b: Partial<z.infer<typeof departmentBody>>) {
  if (b.memberIds && (await Membership.countDocuments({ ownerId: account, memberId: { $in: b.memberIds } })) !== new Set(b.memberIds).size) throw new HttpError(422, 'invalid', 'One of those people isn’t in this organization any more');
  return { ...b, ...(b.memberIds ? { memberIds: [...new Set(b.memberIds)] } : {}), ...(b.projectIds ? { projectIds: await ownProjects(account, b.projectIds) } : {}) };
}
const taken = (list: { name: string; _id: unknown }[], name?: string, except?: string) => {
  if (name && list.some((d) => String(d._id) !== except && d.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'duplicate', 'There is already a department with that name');
};
export const postDepartment: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const b = await checked(ownerOf(req), departmentBody.partial({ memberIds: true, allProjects: true, projectIds: true }).parse(req.body)), org = await record(req);
    if (org.departments.length >= MAX_DEPARTMENTS) throw new HttpError(409, 'full', `An organization can have up to ${MAX_DEPARTMENTS} departments`);
    taken(org.departments, b.name);
    org.departments.push(b as never); await org.save();
    await audit(req, 'department.create', org.accountId, `Added the department ${b.name}`);
    await teamEvent(req, org.accountId, { kind: 'department', summary: `Added the department ${b.name}`, url: PAGE });
    res.status(201).json({ data: org.departments[org.departments.length - 1] });
  } catch (e) { next(e); }
};
async function department(req: Request) {
  const org = await Organization.findOne({ accountId: ownerOf(req) }), d = org?.departments.find((x) => String(x._id) === req.params.id);
  if (!org || !d) throw notFound('Department');
  return { org, d };
}
export const patchDepartment: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const { org, d } = await department(req), b = await checked(org.accountId, departmentBody.partial().parse(req.body));
    taken(org.departments, b.name, String(d._id));
    for (const [k, v] of Object.entries(b)) if (v !== undefined) d.set(k, v);
    await org.save();
    await audit(req, 'department.edit', org.accountId, `Changed the department ${d.name}`);
    await teamEvent(req, org.accountId, { kind: 'department', summary: `Changed the department ${d.name}`, url: PAGE });
    res.json({ data: d });
  } catch (e) { next(e); }
};
/** Its people and projects stay; they only stop seeing what came with it. */
export const deleteDepartment: RequestHandler = async (req, res, next) => {
  try {
    manageTeam(req);
    const { org, d } = await department(req), name = d.name;
    org.departments.pull(d._id); await org.save();
    await audit(req, 'department.delete', org.accountId, `Removed the department ${name}`);
    await teamEvent(req, org.accountId, { kind: 'department', summary: `Removed the department ${name}`, url: PAGE });
    res.status(204).end();
  } catch (e) { next(e); }
};

// ---------- starting another, and removing an empty one ----------
export const postOrganizations: RequestHandler = async (req, res, next) => {
  try {
    clientOnly(req);
    const { name } = z.object({ name: nameField }).strict().parse(req.body), me = req.principal!.clerkUserId;
    if (await Organization.countDocuments({ ownerPerson: me }) > MAX_ORGS) throw new HttpError(409, 'full', `You can start up to ${MAX_ORGS} organizations. Write to us if you need more.`);
    let id = me;
    if (await ownInUse(me) || !(await Membership.exists({ memberId: me }))) { // their own account is an organization already
      await keepOwn(me);
      id = newOrgId();
      await Organization.create({ accountId: id, ownerPerson: me, name });
    } else await Organization.create({ accountId: me, ownerPerson: me, name }); // only ever a member until now
    await audit(req, 'organization.create', id, `Started the organization ${name}`);
    res.status(201).json({ data: { id, name } });
  } catch (e) { next(e); }
};
export const deleteOrganization: RequestHandler = async (req, res, next) => {
  try {
    ownerOnly(req);
    const account = ownerOf(req);
    if (!isOrgId(account)) throw new HttpError(409, 'invalid_state', 'This one is part of your login. To close it, delete your account in Settings.');
    if (await Membership.exists({ ownerId: account }) || await hasRecords(account)) throw new HttpError(409, 'in_use', 'It still has people, projects or other work in it, so it can’t be removed.');
    const org = await Organization.findOneAndDelete({ accountId: account });
    await Invitation.deleteMany({ ownerId: account });
    if (cloudinaryConfigured) await drop(org?.logoId);
    await audit(req, 'organization.delete', account, `Removed the organization ${org?.name ?? ''}`);
    res.status(204).end();
  } catch (e) { next(e); }
};
