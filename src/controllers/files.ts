import type { RequestHandler } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { HttpError, notFound } from '../lib/errors.js';
import { canSeeProject, limitedProjects, ownerOf } from '../lib/access.js';
import { Contract } from '../models/Admin.js';
import { Membership } from '../models/Team.js';
import { Project } from '../models/Work.js';
import { personOf } from '../services/orgs.js';
import { emailTeam, pushToTeam } from '../services/teamNotify.js';
import { removedIds } from '../services/projectRemoval.js';
import { teamEvent } from '../services/teamEvents.js';
import { FileAsset } from '../models/FileAsset.js';
import { cloudinary, clientFolder } from '../services/cloudinary.js';
import { audit } from '../lib/audit.js';
import { notify } from '../services/notify.js';
import { pushNotification } from '../services/push.js';
import { registerSchema } from '../schemas/files.js';

/** Handlers for routes/files.ts (wiring, paths and middleware live there). */
export const MAX_BYTES = 50 * 1024 * 1024;

export const ALLOWED = 'pdf,doc,docx,xls,xlsx,ppt,pptx,txt,csv,zip,png,jpg,jpeg,webp,svg,fig,mp4,mov';

/** Whose folder a request targets: clients only their own; staff may name a client. */
export const targetOwner = (req: Request) => {
  const asked = typeof req.query.clientId === 'string' ? req.query.clientId : req.body?.clientId;
  return req.principal!.role !== 'client' && asked ? String(asked) : ownerOf(req);
};

/**
 * Whether this person may see a file. A member limited to some projects sees files on those projects and files they
 * uploaded themselves; account-level files (no project) are for everyone else on the account.
 */
const canSeeFile = (req: Request, f: { clerkUserId: string; projectId?: string | null; uploadedBy: string }) =>
  req.principal!.role !== 'client' || (f.clerkUserId === ownerOf(req) && (f.uploadedBy === req.principal!.clerkUserId || canSeeProject(req, f.projectId)));

/**
 * Which of these files this person may delete. Clients: their own, and the owner or an admin also what colleagues added, even ones
 * who have left. Never ours, and never one a sent or signed contract depends on.
 */
async function deletable(req: Request, files: { id: string; uploadedBy: string; fromClient?: boolean | null }[]): Promise<Set<string>> {
  const p = req.principal!, staff = p.role !== 'client';
  if (p.readOnly || !files.length) return new Set();
  const manages = !staff && (p.orgRole !== 'member' || !!p.teamAdmin), account = ownerOf(req);
  // Files from before `fromClient` was kept: theirs when a current colleague added them.
  const people = manages ? new Set<string>([await personOf(account), ...(await Membership.distinct('memberId', { ownerId: account }))]) : new Set<string>();
  const held = new Set(await Contract.distinct('fileId', { fileId: { $in: files.map((f) => f.id) }, status: { $in: ['sent', 'signed'] } }));
  return new Set(files.filter((f) => !held.has(f.id) && (staff || f.uploadedBy === p.clerkUserId || (manages && (f.fromClient || people.has(f.uploadedBy))))).map((f) => f.id));
}

/** A private download link that lasts `days` (1-7), for sharing outside the portal. */
export const shareUrl = (f: { publicId: string; format?: string | null; resourceType: string }, days: number) =>
  cloudinary.utils.private_download_url(f.publicId, f.format ?? '', { resource_type: f.resourceType, type: 'authenticated', attachment: true, expires_at: Math.round(Date.now() / 1000) + days * 86_400 });

// Step 1: the browser asks for a signature, then uploads straight to Cloudinary (the file never touches this server).
export const postSign: RequestHandler = (req, res) => {
  const params = { timestamp: Math.round(Date.now() / 1000), folder: clientFolder(targetOwner(req)), type: 'authenticated', allowed_formats: ALLOWED };
  const signature = cloudinary.utils.api_sign_request(params, env.CLOUDINARY_API_SECRET!);
  res.json({ data: { ...params, signature, apiKey: env.CLOUDINARY_API_KEY, cloudName: env.CLOUDINARY_CLOUD_NAME, maxBytes: MAX_BYTES } });
};

// Step 2: record it. Cloudinary is asked directly, so the browser can't claim a file it didn't upload or one in another folder.
export const postFiles: RequestHandler = async (req, res, next) => {
  try {
    const b = registerSchema.parse(req.body);
    const owner = targetOwner(req);
    if (!b.publicId.startsWith(`${clientFolder(owner)}/`)) throw new HttpError(403, 'forbidden', 'File is outside the permitted folder');
    const asset = await cloudinary.api.resource(b.publicId, { resource_type: b.resourceType, type: 'authenticated' }).catch(() => null);
    if (!asset) throw new HttpError(422, 'upload_not_found', 'That upload was not found in storage');
    if (asset.bytes > MAX_BYTES) {
      await cloudinary.uploader.destroy(b.publicId, { resource_type: b.resourceType, type: 'authenticated' });
      throw new HttpError(413, 'too_large', 'File too large');
    }
    if (b.projectId && !canSeeProject(req, b.projectId)) throw new HttpError(403, 'forbidden', 'You don’t have access to that project');
    if (b.projectId && (await removedIds(owner)).includes(b.projectId)) throw new HttpError(409, 'removed', 'That project was removed, so nothing can be added to it');
    const doc = await FileAsset.create({ clerkUserId: owner, uploadedBy: req.principal!.clerkUserId, fromClient: req.principal!.role === 'client' || undefined, projectId: b.projectId, name: b.name, publicId: b.publicId, resourceType: b.resourceType, format: asset.format, bytes: asset.bytes });
    await teamEvent(req, owner, { kind: 'file', summary: `Uploaded ${doc.name}`, projectId: b.projectId, url: '/portal/files' });
    res.status(201).json({ data: doc });
  } catch (e) { next(e); }
};

export const getFiles: RequestHandler = async (req, res, next) => {
  try {
    // Staff without ?clientId= see every client's files; everyone else only their own account's.
    const all = req.principal!.role !== 'client' && typeof req.query.clientId !== 'string';
    const only = req.principal!.role === 'client' ? limitedProjects(req) : null;
    const filter: Record<string, unknown> = all ? {} : { clerkUserId: targetOwner(req) };
    if (only) filter.$or = [{ projectId: { $in: only } }, { uploadedBy: req.principal!.clerkUserId }];
    const files = await FileAsset.find(filter).sort({ createdAt: -1 }).limit(200), mine = await deletable(req, files);
    res.json({ data: files.map((f) => ({ ...f.toJSON(), canDelete: mine.has(f.id) })) });
  } catch (e) { next(e); }
};

// Download: ownership check, then a link that expires in 5 minutes. There is no permanent URL.
export const getByIdDownload: RequestHandler = async (req, res, next) => {
  try {
    const f = await FileAsset.findById(req.params.id).catch(() => null);
    if (!f || !canSeeFile(req, f)) throw notFound('File');
    const url = cloudinary.utils.private_download_url(f.publicId, f.format ?? '', {
      resource_type: f.resourceType, type: 'authenticated', attachment: true, expires_at: Math.round(Date.now() / 1000) + 300,
    });
    res.json({ data: { url, expiresInSeconds: 300 } });
  } catch (e) { next(e); }
};

export const deleteById: RequestHandler = async (req, res, next) => {
  try {
    const f = await FileAsset.findById(req.params.id).catch(() => null);
    if (!f || !canSeeFile(req, f)) throw notFound('File');
    // The signed document is the evidence, and one out for signing is checked against this file.
    if (await Contract.exists({ fileId: f.id, status: { $in: ['sent', 'signed'] } })) throw new HttpError(409, 'in_contract', 'This file belongs to a contract that was sent or signed, so it can’t be deleted');
    if (!(await deletable(req, [f])).has(f.id)) throw new HttpError(403, 'forbidden', 'Only the person who added this file, or your organization’s owner or an admin, can delete it. Files from Hectyk stay until we remove them.');
    await cloudinary.uploader.destroy(f.publicId, { resource_type: f.resourceType, type: 'authenticated' });
    await f.deleteOne();
    if (req.principal!.role !== 'client') await audit(req, 'file.delete', f.id, `File "${f.name}" deleted`);
    res.status(204).end();
  } catch (e) { next(e); }
};

export const postByIdShare: RequestHandler = async (req, res, next) => {
  try {
    const { days } = z.object({ days: z.number().int().min(1).max(7).default(7) }).parse(req.body ?? {});
    const f = await FileAsset.findById(req.params.id).catch(() => null);
    if (!f) throw notFound('File');
    const expiresAt = new Date(Date.now() + days * 86_400_000);
    await audit(req, 'file.share', f.id, `Share link for "${f.name}" (${days} day${days === 1 ? '' : 's'})`);
    res.json({ data: { url: shareUrl(f, days), expiresAt } });
  } catch (e) { next(e); }
};

// Staff announce a deliverable to the client (the `file` email); staff supply the client's address.
export const postByIdAnnounce: RequestHandler = async (req, res, next) => {
  try {
    const b = z.object({ clientEmail: z.string().email(), projectName: z.string().min(1).max(120) }).parse(req.body);
    const f = await FileAsset.findById(req.params.id).catch(() => null);
    if (!f) throw notFound('File');
    const data = { file_name: f.name, project_name: b.projectName, project_url: env.PORTAL_ENABLED ? `${env.APP_URL}/portal/files` : shareUrl(f, 7) };
    const r = await notify({ to: b.clientEmail, recipientId: f.clerkUserId, template: 'file', data, dedupeKey: `file-${f.id}` });
    // Everyone else on the account who can see the file's project hears about it in the portal (a share link is never emailed to them).
    if (env.PORTAL_ENABLED) {
      await emailTeam({ ownerId: f.clerkUserId, template: 'file', data, dedupeKey: `file-${f.id}`, projectId: f.projectId, strict: true, alreadySent: [b.clientEmail], includeOwner: true });
      const project = f.projectId ? await Project.findById(f.projectId).select('name').lean().catch(() => null) : null;
      const note = { title: `New file: ${f.name}`, body: project?.name, url: '/portal/files' };
      await pushNotification(f.clerkUserId, note, 'updates');
      await pushToTeam(f.clerkUserId, note, 'updates', { projectId: f.projectId, strict: true });
    }
    await audit(req, 'file.announce', f.id, `File "${f.name}" sent to ${b.clientEmail}`);
    res.json({ data: { email: r.status } });
  } catch (e) { next(e); }
};
