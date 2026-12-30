import { COMMIT_ID_PATTERN, isZeroCommitId } from '@libs/common/utils/commit-id';

const BRANCH_REF = 'refs/heads/';

export interface DefaultBranchPush {
    branch: string;
    after: string;
}

/**
 * The default branch by default. Other branches are candidates only when the caller
 * checks for a configured source before recording. Runtime resolves the head via Git.
 */
export function defaultBranchPushOf(
    event: string,
    payload:
        | {
              ref?: string;
              after?: string;
              deleted?: boolean;
              repository?: { default_branch?: string; fork?: boolean };
          }
        | undefined,
    includeConfigurationBranches = false,
): DefaultBranchPush | null {
    const ref = payload?.ref;
    const branch = ref?.startsWith(BRANCH_REF) ? ref.slice(BRANCH_REF.length) : '';
    if (
        event !== 'push' ||
        !branch ||
        payload?.deleted === true ||
        payload?.repository?.fork === true ||
        (!includeConfigurationBranches && payload?.repository?.default_branch !== branch) ||
        typeof payload?.after !== 'string' ||
        !COMMIT_ID_PATTERN.test(payload.after) ||
        isZeroCommitId(payload.after)
    ) {
        return null;
    }
    return { branch, after: payload.after };
}
