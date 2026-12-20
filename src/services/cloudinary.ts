import { v2 as cloudinary } from 'cloudinary';
import { env } from '../config/env.js';

export const cloudinaryConfigured = Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET);
if (cloudinaryConfigured)
  cloudinary.config({ cloud_name: env.CLOUDINARY_CLOUD_NAME, api_key: env.CLOUDINARY_API_KEY, api_secret: env.CLOUDINARY_API_SECRET, secure: true });

export { cloudinary };
/** Every client's files live under their own folder; a publicId outside it is never accepted. */
export const clientFolder = (clerkUserId: string) => `hectyk/clients/${clerkUserId}`;
