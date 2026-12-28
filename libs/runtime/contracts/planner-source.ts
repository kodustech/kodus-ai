import { z } from 'zod';
import { parseStrictJson } from '@libs/runtime/protocol/strict-json';
import { CommitShaSchema } from './commit-sha';

export const PLANNER_SOURCE_PATH = 'internal/runtime/planner-source';
export const PLANNER_SOURCE_LIMITS = {
    bytes: 300_000,
    readBytes: 256 * 1024,
    listEntries: 400,
    cacheEntries: 32,
    treePaths: 100_000,
    commits: 10,
    /** Paths of one `files` request, and paths of one page of `tree`. */
    files: 50,
    treePage: 5_000,
    /** Bytes of text (or of paths) one answer carries; the caller asks again for what it leaves out. */
    batchBytes: 200_000,
} as const;
const base = {
    v: z.literal(1),
    scope: z.strictObject({
        runId: z.uuid(),
        attempt: z.number().int().positive(),
    }),
};
const target = { side: z.enum(['base', 'head']), path: z.string().max(1024) };
export const PlannerSourceRequestSchema = z.discriminatedUnion('op', [
    z.strictObject({ ...base, op: z.literal('context') }),
    z.strictObject({ ...base, ...target, op: z.literal('list') }),
    z.strictObject({ ...base, ...target, op: z.literal('exists') }),
    z.strictObject({
        ...base,
        ...target,
        op: z.literal('read'),
        maxBytes: z.number().int().min(1).max(PLANNER_SOURCE_LIMITS.readBytes),
    }),
    // The base commit only. Many files, and the whole tree, in few calls: one call per file met the API's request limit.
    z.strictObject({
        ...base,
        op: z.literal('files'),
        paths: z
            .array(z.string().max(1024))
            .min(1)
            .max(PLANNER_SOURCE_LIMITS.files),
        maxBytes: z.number().int().min(1).max(PLANNER_SOURCE_LIMITS.readBytes),
    }),
    z.strictObject({
        ...base,
        op: z.literal('tree'),
        offset: z.number().int().min(0).max(PLANNER_SOURCE_LIMITS.treePaths),
    }),
    // The base commit's history only. A product that predates it answers 400, and the plan goes on without the history.
    z.strictObject({
        ...base,
        op: z.literal('history'),
        path: z.string().max(1024),
        limit: z.number().int().min(1).max(PLANNER_SOURCE_LIMITS.commits),
    }),
]);
export type PlannerSourceRequest = z.infer<typeof PlannerSourceRequestSchema>;
export const PlannerSourceResponseSchema = z.union([
    z.strictObject({
        repositoryName: z.string().min(1).max(1024),
        baseSha: CommitShaSchema,
        headSha: CommitShaSchema,
        changedPaths: z.array(z.string().max(1024)).max(501),
    }),
    z.strictObject({
        entries: z
            .array(z.string().max(1024))
            .max(PLANNER_SOURCE_LIMITS.listEntries),
    }),
    z.strictObject({
        text: z.string().max(PLANNER_SOURCE_LIMITS.bytes).nullable(),
    }),
    z.strictObject({ exists: z.boolean() }),
    // Each path answered, in the order asked; the ones left out did not fit and are asked for again.
    z.strictObject({
        files: z
            .array(
                z.strictObject({
                    path: z.string().max(1024),
                    text: z
                        .string()
                        .max(PLANNER_SOURCE_LIMITS.bytes)
                        .nullable(),
                }),
            )
            .min(1)
            .max(PLANNER_SOURCE_LIMITS.files),
        /** Files of this request the platform read one call each (RepoReader.singleReads): the caller reads fewer then. */
        singleReads: z.number().int().min(0).optional(),
    }),
    // One page of the tree; `next` is where the following one starts. Null: this platform lists no tree.
    z.strictObject({
        paths: z
            .array(z.string().max(1024))
            .max(PLANNER_SOURCE_LIMITS.treePage)
            .nullable(),
        next: z.number().int().positive().optional(),
    }),
    z.strictObject({
        commits: z
            .array(
                z.strictObject({
                    sha: z.string().min(1).max(64),
                    date: z.string().max(40).optional(),
                    subject: z.string().max(300),
                }),
            )
            .max(PLANNER_SOURCE_LIMITS.commits)
            .nullable(),
    }),
]);
export type PlannerSourceResponse = z.infer<typeof PlannerSourceResponseSchema>;
export function parsePlannerSourceResponse(
    input: unknown,
): PlannerSourceResponse {
    const value =
        typeof input === 'string' ? parseStrictJson(input, 32) : input;
    if (
        Buffer.byteLength(JSON.stringify(value), 'utf8') >
        PLANNER_SOURCE_LIMITS.bytes
    )
        throw Error('source response too large');
    return PlannerSourceResponseSchema.parse(value);
}
