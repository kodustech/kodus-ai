import { z } from 'zod';

export const scanFixVerdictSchema = z.object({
    result: z.enum(['fixed', 'unchanged', 'uncertain']),
    evidence: z.string().max(500),
});
