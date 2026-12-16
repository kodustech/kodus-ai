const FULL_SHA = /^[0-9a-f]{40}$/;
const ZERO_SHA = /^0{40}$/;

/** Default branch push or a candidate for the configuration gate. Ignore deleted branches. */
export function gitlabDefaultBranchPushOf(
    event: string,
    payload: any,
    includeConfigurationBranches = false,
): { branch: string; after: string } | null {
    if (event !== 'Push Hook') return null;
    const defaultBranch = payload?.project?.default_branch;
    const branch =
        typeof payload?.ref === 'string' &&
        payload.ref.startsWith('refs/heads/')
            ? payload.ref.slice(11)
            : '';
    const after = String(payload?.after ?? '').toLowerCase();
    if (
        typeof defaultBranch !== 'string' ||
        !defaultBranch ||
        !branch ||
        (!includeConfigurationBranches && branch !== defaultBranch) ||
        !FULL_SHA.test(after) ||
        ZERO_SHA.test(after)
    ) {
        return null;
    }
    return { branch, after };
}
