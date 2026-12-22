import { createHash } from 'node:crypto';
import { HttpError } from '../lib/errors.js';
import { cloudinary, cloudinaryConfigured } from './cloudinary.js';

type StoredFile = { publicId: string; format?: string | null; resourceType: string };

/** A private link to a stored file that works for `seconds`. There is never a permanent URL. */
export const privateFileUrl = (f: StoredFile, seconds: number, attachment = false) =>
  cloudinary.utils.private_download_url(f.publicId, f.format ?? '', { resource_type: f.resourceType, type: 'authenticated', attachment, expires_at: Math.round(Date.now() / 1000) + seconds });

const MAX = 50 * 1024 * 1024;

/**
 * sha256 (hex) of a stored file's bytes, read from storage through a 60-second private link. Used to fix exactly which
 * document a contract signature covers. Throws 503 when storage isn't configured, 502 when storage can't be read.
 */
export async function hashStoredFile(f: StoredFile): Promise<string> {
  if (!cloudinaryConfigured) throw new HttpError(503, 'storage_unconfigured', 'File storage is not configured on the server');
  const res = await fetch(privateFileUrl(f, 60)).catch(() => null);
  if (!res?.ok || !res.body) throw new HttpError(502, 'storage_unreachable', 'The contract file could not be read from storage');
  const h = createHash('sha256');
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX) throw new HttpError(413, 'too_large', 'The contract file is too large');
    h.update(chunk);
  }
  return h.digest('hex');
}
