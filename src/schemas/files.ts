import { z } from 'zod';

/** Request validation for routes/files.ts. */
export const registerSchema = z.object({ publicId: z.string().min(1), resourceType: z.enum(['image', 'video', 'raw']), name: z.string().min(1).max(200), projectId: z.string().max(100).optional() });
