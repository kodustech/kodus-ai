import { z } from 'zod';

// The changed files of a PR that another environment of the same repository tests. The product finds them from the
// environments' scopes (api/domain/environment-scope.ts), the Run leaves them out of its own untested changes, and
// its comment and page name the environment they belong to.

export const OTHER_ENVIRONMENT_NAME_MAX = 100;

export const FileOfOtherEnvironmentSchema = z.strictObject({
    path: z.string().min(1).max(1_024),
    /** The environment's display name: an admin's text, shown in a code span. */
    environment: z.string().min(1).max(OTHER_ENVIRONMENT_NAME_MAX),
});
export type FileOfOtherEnvironment = z.infer<typeof FileOfOtherEnvironmentSchema>;

/** How many files a report or a page names; the rest are counted. */
export const FILES_OF_OTHERS_SHOWN = 100;

/** "12 in `owner`, 3 in `waiter`": the files by environment, the most first. */
export function filesByEnvironment(files: readonly FileOfOtherEnvironment[]): Array<{ environment: string; files: number }> {
    const by = new Map<string, number>();
    for (const f of files) by.set(f.environment, (by.get(f.environment) ?? 0) + 1);
    return [...by].map(([environment, n]) => ({ environment, files: n })).sort((a, b) => b.files - a.files || a.environment.localeCompare(b.environment));
}
