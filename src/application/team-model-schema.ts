import { profileHarnesses } from '../harness/subscription-profiles.js';
import { SESSION_BACKENDS } from '../session/backends.js';
import { z } from 'zod';
export const token = z.string().regex(/^[a-zA-Z0-9._\[\]-]{1,128}$/);
export const selection = z.union([
  token,
  z
    .object({
      harness: z.enum(profileHarnesses),
      session: z.enum(SESSION_BACKENDS),
      model: token,
      effort: token.nullable(),
    })
    .strict(),
]);
export const teamBrains = z
  .object({
    development: selection.optional(),
    critic: selection.optional(),
    coordination: selection.optional(),
    research: selection.optional(),
  })
  .strict();
export type TeamBrain = z.infer<typeof selection>;
export type TeamBrains = z.infer<typeof teamBrains>;
