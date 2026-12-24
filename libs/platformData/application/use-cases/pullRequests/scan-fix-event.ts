import { createHash } from 'node:crypto';
import type { PlatformType } from '@libs/core/domain/enums';
import type { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { repositoryHost } from '@libs/issues/domain/scan-fingerprint';
import type { ScanFixJob } from '../../../infrastructure/adapters/repositories/schemas/scan-fix-job.model';

const pullRequestOf = (payload: any) =>
    payload.pull_request ??
    payload.pullrequest ??
    payload.object_attributes ??
    payload.resource?.pullRequest ??
    payload.resource;

export function isMergedPullRequest(payload: any): boolean {
    if (!payload) return false;
    const pr = pullRequestOf(payload);
    if (!pr) return false;
    const action = String(pr.status ?? pr.state ?? '').toLowerCase();
    return (
        pr.merged === true ||
        action === 'merged' ||
        pr.action === 'merge' ||
        (action === 'completed' &&
            !!payload.resource &&
            (!pr.mergeStatus || pr.mergeStatus === 'succeeded'))
    );
}
// Only lifecycle metadata crosses the webhook boundary. The verifier reads
// paths and contents from the configured connection, never from a PR body.
export function scanFixEvent(
    payload: any,
    platform: PlatformType,
    scope: OrganizationAndTeamData,
    repositoryId: string,
    number: number,
): ScanFixJob | undefined {
    const { organizationId, teamId } = scope;
    const pr = pullRequestOf(payload);
    if (
        !pr ||
        !organizationId ||
        !teamId ||
        !repositoryId ||
        !Number.isSafeInteger(number) ||
        number < 1
    )
        return;
    const url =
        pr.html_url ?? pr.links?.html?.href ?? pr._links?.web?.href ?? pr.url;
    if (
        typeof url !== 'string' ||
        !/^https?:\/\//i.test(url) ||
        url.length > 2048
    )
        return;
    const host = repositoryHost(url);
    if (!host || new URL(url).username || new URL(url).password) return;
    const branch =
        pr.base?.ref ??
        pr.destination?.branch?.name ??
        pr.target_branch ??
        pr.targetRefName;
    if (typeof branch !== 'string' || !branch) return;
    const action = String(pr.status ?? pr.state ?? '').toLowerCase();
    const merged = isMergedPullRequest(payload);
    const state = merged
        ? 'merged'
        : ['closed', 'declined', 'abandoned', 'completed'].includes(action) ||
            payload.action === 'closed' ||
            pr.action === 'close'
          ? 'closed'
          : ['open', 'opened', 'active', 'reopened'].includes(action)
            ? 'open'
            : undefined;
    if (!state) return;
    const sha =
        pr.merge_commit_sha ??
        pr.merge_commit?.hash ??
        pr.properties?.mergeCommit?.id ??
        pr.lastMergeCommit?.commitId ??
        pr.squash_commit_sha ??
        // GitLab: a fast-forward makes no commit, so the last one is the merge.
        pr.last_commit?.id;
    const eventAt = new Date(
        pr.merged_at ??
            pr.closed_at ??
            pr.closedDate ??
            pr.updated_at ??
            pr.updated_on ??
            pr.creationDate,
    );
    if (!Number.isFinite(eventAt.getTime())) return;
    const _id = createHash('sha256')
        .update(
            JSON.stringify([
                organizationId,
                teamId,
                platform,
                host,
                repositoryId,
                number,
            ]),
        )
        .digest('hex');
    return {
        _id,
        organizationId,
        teamId,
        platform,
        host,
        repositoryId,
        number,
        url,
        branch: branch.replace(/^refs\/heads\//, ''),
        state,
        eventAt,
        sha:
            // Bitbucket Cloud sends it shortened.
            merged && typeof sha === 'string' && /^[a-f0-9]{7,64}$/i.test(sha)
                ? sha
                : '',
        due: new Date(Date.now() + 5000),
        attempts: 0,
        expires: new Date(Date.now() + 14 * 86400000),
    };
}
