import { z } from 'zod';

/**
 * What `suite.pr_selection` picked for a pull request (libs/runtime/suite selectPrSpecs), on the suite command and on a Run's suite
 * section: the specs (relative to the suite's cwd), how many specs the suite has at the PR head, the always rule as `@<tag> <value>`
 * when the recipe has one, and the areas the change touched.
 */
export const SuitePrSelectionSchema = z.strictObject({
    specs: z.array(z.string().min(1).max(512)).min(1).max(5_000),
    total: z.number().int().min(1).max(5_000),
    always: z.string().min(1).max(256).optional(),
    areas: z.array(z.string().min(1).max(256)).max(500),
});
export type SuitePrSelection = z.infer<typeof SuitePrSelectionSchema>;
