import { z } from 'zod';

export const sendForSignatureBody = z.object({
  signerName: z.string().trim().min(1).max(120),
  signerEmail: z.string().trim().toLowerCase().email().max(254),
});

/** The public signing form (urlencoded). The checkbox posts "yes" only when ticked. */
export const signFormBody = z.object({
  typedName: z.string().trim().min(2).max(120),
  agree: z.literal('yes'),
});
