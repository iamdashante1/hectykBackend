import { z } from 'zod';
import { TESTIMONIAL_STATES } from '../models/Testimonial.js';

const line = (max: number) => z.string().trim().max(max).regex(/^[^\r\n]*$/, 'One line only');
export const testimonialBody = z.object({
  rating: z.number().int().min(1).max(5),
  quote: z.string().trim().min(20).max(800),
  name: line(80).min(2),
  role: line(80).default(''),
  company: line(120).default(''),
  agree: z.literal(true), // they agree to it being shown on the website
}).strict();
export const decisionBody = z.object({ status: z.enum(['published', 'declined']), version: z.number().int().min(1) }).strict();
export const statusQuery = z.enum(TESTIMONIAL_STATES).optional();
