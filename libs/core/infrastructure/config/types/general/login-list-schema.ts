import { z } from 'zod';

/** Provider usernames (bots included), team slugs or PR labels. */
export const loginListSchema = z
    .array(z.string().trim().min(1).max(200))
    .max(50);
