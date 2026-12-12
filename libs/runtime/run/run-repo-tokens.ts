import { z } from 'zod';

import { MAX_WORKSPACE_REPOSITORIES } from '@libs/runtime/contracts/workspace';

import { SEALED_PREFIX } from './sealed-secret';

// Fresh download tokens for a Run whose own expired before its claim was
// started. A Run's tokens are minted when it is requested and live an hour
// (a GitHub installation token, and the source ticket of an org connected
// with a personal token: SOURCE_TICKET_TTL_MS); a Run that waited that long
// for room on a cell found its source ticket refused (the product's 410,
// blocker `platform/source_expired`) and ended "could not boot" with nothing
// started. The worker now asks for new ones once and acquires again, as a
// setup does (setup-repo-tokens.ts) and as a fork approval mints them for a
// Run that waited for a maintainer.
//
// POST /internal/runtime/run-repo-tokens, `Authorization: Bearer <Run
// token>` (the request's runToken, opened with the runId, as the planner's
// call). The product:
//   - 401 when the Run token does not verify or expired;
//   - 403 when the body's scope is not the token's Run and attempt;
//   - 404 when the Run is not the token's org's;
//   - 409 when the Run has finished;
//   - 429 { code: 'too_many_token_requests' } past RUN_REPO_TOKENS_CALLS_MAX
//     calls for one attempt of the Run;
//   - 200 with one new token per side of the Run's repository, and of every
//     other repository of a multi-repository Run (each side's, by
//     repositoryId), sealed for the runId (sealForRuntime). A member no
//     longer in the environment gets none (its claim is refused, naming it).
// The worker never sends a token, a repository name or an org: the Run token
// says which Run, and the product reads the rest from its records.

export const RUN_REPO_TOKENS_PATH = 'internal/runtime/run-repo-tokens';

/** The most calls one attempt of a Run may make: one refetch per side, plus three asked again (a reset, a timeout, a 502/503). */
export const RUN_REPO_TOKENS_CALLS_MAX = 2 + 3;

/** The top-level `code` of the 429. */
export const RUN_REPO_TOKENS_TOO_MANY = 'too_many_token_requests';

const Sealed = z.string().startsWith(SEALED_PREFIX).max(4_096);

export const RunRepoTokensRequestSchema = z.strictObject({
    v: z.literal(1),
    scope: z.strictObject({ runId: z.string().min(1).max(200), attempt: z.number().int().min(1).max(10_000) }),
});
export type RunRepoTokensRequest = z.infer<typeof RunRepoTokensRequestSchema>;

export const RunRepoTokensResponseSchema = z.strictObject({
    /** The base side's token of the Run's repository (the request's repoToken). */
    repoToken: Sealed,
    /** The PR side's own token (each claim revokes the one it fetched with). */
    prRepoToken: Sealed,
    /** Every other repository of a multi-repository Run; absent for one repository. */
    workspace: z
        .array(z.strictObject({ repositoryId: z.string().min(1).max(200), sealedRepoToken: Sealed, sealedPrRepoToken: Sealed.optional() }))
        .min(1)
        .max(MAX_WORKSPACE_REPOSITORIES)
        .optional(),
});
export type RunRepoTokensResponse = z.infer<typeof RunRepoTokensResponseSchema>;
