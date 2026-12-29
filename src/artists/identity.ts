import { z } from 'zod';

/** La misma ficha para artistas manuales y creados por la IA: todas las herramientas trabajan sobre ella. */
export const Identity = z.object({
  genre: z.string(), personality: z.string(), biography: z.string(), language: z.string(),
  voice: z.string(), sound: z.string(), appearance: z.string(), wardrobe: z.string(),
  visual_style: z.string(), visual_prompt: z.string(), tone: z.string(), themes: z.string(), avoid: z.string(),
});
/** Al editar a mano se puede rellenar poco a poco. */
export const IdentityInput = z.object(Object.fromEntries(Object.keys(Identity.shape).map((k) => [k, z.string().max(8000).optional()]))) as z.ZodType<Partial<z.infer<typeof Identity>>>;
