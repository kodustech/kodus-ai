import { z } from 'zod';

const entries = z.array(z.string().trim().min(1).max(200)).max(100);

/**
 * Who may dismiss Kody's review findings (#2952): replying in a finding's
 * thread or resolving it. `users` are provider user ids, as the members list
 * gives them; `teams` are provider team slugs (GitHub teams, GitLab groups,
 * Azure DevOps teams). Absent, or both lists empty: anyone, as before.
 * Resolved at repository scope; a directory cannot set it.
 */
export const findingDismissalSchema = z
    .object({
        users: entries.optional(),
        teams: entries.optional(),
    })
    .strict();

export type FindingDismissalConfig = z.infer<typeof findingDismissalSchema>;
