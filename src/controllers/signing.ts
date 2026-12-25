import type { Request, RequestHandler, Response } from 'express';
import { env } from '../config/env.js';
import { idParam } from '../lib/access.js';
import { audit } from '../lib/audit.js';
import { HttpError, notFound } from '../lib/errors.js';
import { sendPage } from '../lib/page.js';
import { apiUrl, hashToken, linkTokenShape, newLinkToken } from '../lib/tokens.js';
import { Contract } from '../models/Admin.js';
import { FileAsset } from '../models/FileAsset.js';
import { bannedLink, refuseIfBanned } from '../services/bans.js';
import { hashStoredFile, privateFileUrl } from '../services/fileBytes.js';
import { day, notify } from '../services/notify.js';
import { notifyStaff } from '../services/push.js';
import { sendForSignatureBody, signFormBody } from '../schemas/signing.js';

/**
 * Click-to-sign contracts. Staff send a contract (its PDF must be uploaded); the client gets a single-use link that lasts
 * 30 days, reads the PDF, types their name and accepts. We record the name, time, IP, browser and the sha256 of the PDF
 * they were shown, and refuse to record a signature if the stored file changed after it was sent.
 */
const LINK_DAYS = 30;
const home = { href: env.APP_URL, label: 'Go to hectyk.com' };
const short = (h?: string | null) => (h ? `${h.slice(0, 12)}…${h.slice(-6)}` : '');

/** Issues a fresh link (any earlier link stops working) and emails it. Shared by send and resend. */
async function issueLink(req: Request, c: InstanceType<typeof Contract>, verb: 'sent' | 'resent') {
  const { token, hash } = newLinkToken();
  const signUrl = apiUrl(`/api/sign/${token}`)!;
  c.signTokenHash = hash;
  c.signTokenExpiresAt = new Date(Date.now() + LINK_DAYS * 86_400_000);
  await c.save();
  const email = await notify({
    to: c.signer!.email!, template: 'contract-sign',
    data: { client_name: c.signer!.name!, contract_title: c.title, sign_url: signUrl, expires_in: `${LINK_DAYS} days` },
    // A new token is a new event, so a resend is a new email; a retried request with the same token is not.
    dedupeKey: `contract-sign-${hash.slice(0, 24)}`,
  });
  await audit(req, `contract.${verb === 'sent' ? 'send' : 'resend'}`, c.id, `Contract "${c.title}" ${verb} to ${c.signer!.email} for signature`);
  return { data: { contract: c, signUrl, expiresAt: c.signTokenExpiresAt, email: email.status } };
}

export const postContractSend: RequestHandler = async (req, res, next) => {
  try {
    const b = sendForSignatureBody.parse(req.body);
    if (!apiUrl('/')) throw new HttpError(503, 'signing_unconfigured', 'Online signing needs API_PUBLIC_URL set on the server');
    const c = await Contract.findById(idParam(req));
    if (!c) throw notFound('Contract');
    if (c.status !== 'draft') throw new HttpError(409, 'invalid_state', `A ${c.status} contract can’t be sent for signature`);
    if (!c.fileId) throw new HttpError(422, 'contract_file_missing', 'Attach the contract PDF before sending it');
    const f = await FileAsset.findById(c.fileId).catch(() => null);
    if (!f) throw new HttpError(422, 'contract_file_missing', 'The attached contract file no longer exists');
    await refuseIfBanned({ account: c.clientId, email: b.signerEmail });
    if (f.clerkUserId !== c.clientId) throw new HttpError(422, 'contract_file_mismatch', 'The attached file belongs to a different client');
    c.documentHash = await hashStoredFile(f);
    c.signer = { name: b.signerName, email: b.signerEmail };
    c.status = 'sent';
    c.sentAt = new Date();
    c.viewedAt = undefined;
    res.json(await issueLink(req, c, 'sent'));
  } catch (e) { next(e); }
};

export const postContractResend: RequestHandler = async (req, res, next) => {
  try {
    if (!apiUrl('/')) throw new HttpError(503, 'signing_unconfigured', 'Online signing needs API_PUBLIC_URL set on the server');
    const c = await Contract.findById(idParam(req));
    if (!c) throw notFound('Contract');
    if (c.status !== 'sent' || !c.documentHash || !c.signer?.email) throw new HttpError(409, 'invalid_state', 'Only a contract sent for online signature can be resent');
    await refuseIfBanned({ account: c.clientId, email: c.signer.email });
    res.json(await issueLink(req, c, 'resent'));
  } catch (e) { next(e); }
};

// ---------- public: the client's side (no account) ----------

const invalidLink = (res: Response) => sendPage(res, 404, { title: 'This link isn’t valid', body: 'It may have expired or been replaced by a newer one. Ask us to send it again.', tone: 'warn', link: home });

async function contractForToken(raw: unknown) {
  const token = String(raw ?? '');
  if (!linkTokenShape.test(token)) return null;
  return Contract.findOne({ signTokenHash: hashToken(token) });
}

export const getSign: RequestHandler = async (req, res, next) => {
  try {
    const c = await contractForToken(req.params.token);
    if (!c || c.status !== 'sent' || !c.signTokenExpiresAt || c.signTokenExpiresAt < new Date()) return invalidLink(res);
    if (await bannedLink(res, { account: c.clientId, email: c.signer?.email })) return;
    const f = c.fileId ? await FileAsset.findById(c.fileId).catch(() => null) : null;
    if (!f) return sendPage(res, 410, { title: 'This contract isn’t available', body: 'The document was removed. Reply to our email and we’ll sort it out.', tone: 'warn', link: home });
    if (!c.viewedAt) { c.viewedAt = new Date(); await c.save(); }
    sendPage(res, 200, {
      title: c.title,
      body: `Hi ${c.signer?.name ?? 'there'}. Please read the contract, then sign it by typing your full name below.`,
      secondaryLink: { href: privateFileUrl(f, 30 * 60), label: 'Read the contract (PDF)' },
      note: `Document fingerprint (sha256): ${short(c.documentHash)}. The reading link works for 30 minutes; reload this page for a new one.`,
      form: {
        action: req.originalUrl, label: 'Sign the contract',
        fields: [
          { name: 'typedName', label: 'Your full name', type: 'text', required: true, maxLength: 120, autocomplete: 'name' },
          { name: 'agree', label: 'I have read this contract and agree to sign it electronically. Typing my name has the same effect as my handwritten signature.', type: 'checkbox', required: true },
        ],
      },
    });
  } catch (e) { next(e); }
};

export const postSign: RequestHandler = async (req, res, next) => {
  try {
    const c = await contractForToken(req.params.token);
    if (!c) return invalidLink(res);
    if (c.status === 'signed') return sendPage(res, 200, { title: 'Already signed', body: `“${c.title}” was signed on ${day(c.signedAt!)}. A confirmation was emailed to you.`, link: home });
    if (c.status !== 'sent' || !c.signTokenExpiresAt || c.signTokenExpiresAt < new Date()) return invalidLink(res);
    if (await bannedLink(res, { account: c.clientId, email: c.signer?.email })) return;
    const b = signFormBody.safeParse(req.body ?? {});
    if (!b.success) return sendPage(res, 422, { title: 'Almost there', body: 'Type your full name and tick the box to sign. Use your browser’s Back button to try again.', tone: 'warn' });
    const f = c.fileId ? await FileAsset.findById(c.fileId).catch(() => null) : null;
    // The file they're signing must be the one we sent: same bytes, same hash.
    const now = f ? await hashStoredFile(f).catch(() => null) : null;
    if (!now) return sendPage(res, 503, { title: 'We couldn’t check the document', body: 'Nothing was signed. Please try again in a few minutes.', tone: 'warn' });
    if (now !== c.documentHash) {
      const person = c.signer?.name ?? 'The client';
      await audit(req, 'contract.mismatch', c.id, `${person} couldn’t sign "${c.title}": the file isn’t the one that was sent`, `client:${c.signer?.email ?? 'unknown'}`);
      await notifyStaff({ title: 'A contract can’t be signed', body: `${person} tried to sign “${c.title}”, but the file changed after it was sent. Send it again.`, url: `/(app)/contract/${c.id}` });
      return sendPage(res, 409, { title: 'This contract changed', body: 'The document is different from the one we sent, so it can’t be signed from this link. We’ve been told and will send you the current version.', tone: 'warn', link: home });
    }

    const at = new Date();
    const signature = { typedName: b.data.typedName, ip: req.ip ?? '', userAgent: String(req.get('user-agent') ?? '').slice(0, 300), at, documentHash: now };
    // Atomic: only a still-sent contract with this exact token can become signed, so a double submit records once.
    const done = await Contract.findOneAndUpdate(
      { _id: c._id, status: 'sent', signTokenHash: c.signTokenHash },
      { $set: { status: 'signed', signedAt: at, signature }, $unset: { signTokenHash: 1, signTokenExpiresAt: 1 } },
      { returnDocument: 'after' },
    );
    if (!done) return sendPage(res, 200, { title: 'Already signed', body: `“${c.title}” has been signed.`, link: home });

    const who = done.signer?.email ?? 'unknown';
    await audit(req, 'contract.sign', done.id, `Contract "${done.title}" signed online by ${b.data.typedName} (${who})`, `client:${who}`);
    await notifyStaff({ title: 'Contract signed', body: `${b.data.typedName} signed “${done.title}”.`, url: `/(app)/contract/${done.id}` });
    if (done.signer?.email)
      await notify({
        to: done.signer.email, template: 'contract-signed',
        data: { client_name: done.signer.name ?? b.data.typedName, contract_title: done.title, signed_name: b.data.typedName, signed_at: day(at), document_hash: now },
        dedupeKey: `contract-signed-${done.id}`,
      });
    sendPage(res, 200, { title: 'Signed. Thank you.', body: `You signed “${done.title}” as ${b.data.typedName}. We’ve emailed you a confirmation.`, note: `Document fingerprint (sha256): ${short(now)}`, link: home });
  } catch (e) { next(e); }
};
