import { env } from '../config/env.js';
import { fingerprint } from '../lib/tokens.js';

/** Logos are public pictures, so they get their own folder, named so it doesn't give away whose account it is. */
export const logoFolder = (account: string) => `hectyk/logos/${fingerprint(`logo:${account}`).slice(0, 24)}`;
export const logoUrl = (id?: string | null) => (id && env.CLOUDINARY_CLOUD_NAME ? `https://res.cloudinary.com/${env.CLOUDINARY_CLOUD_NAME}/image/upload/c_fit,w_192,h_192,q_auto,f_auto/${id.split('/').map(encodeURIComponent).join('/')}` : undefined);

interface Saved { logoId?: string | null; industry?: string | null; website?: string | null; address?: string | null; billingName?: string | null; billingEmail?: string | null }
/** The profile as the portal and the staff app get it. The name is added by the caller (services/orgs.ts accountName). */
export const profile = (o: Saved | null) => ({ logoUrl: logoUrl(o?.logoId), industry: o?.industry ?? '', website: o?.website ?? '', address: o?.address ?? '', billingName: o?.billingName ?? '', billingEmail: o?.billingEmail ?? '' });
