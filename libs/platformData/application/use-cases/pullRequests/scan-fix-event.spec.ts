import { PlatformType } from '@libs/core/domain/enums';
import { scanFixEvent } from './scan-fix-event';
const scope = { organizationId: 'org', teamId: 'team' };
const url = 'https://git.example/team/repo/pull/9';
const sha = 'b'.repeat(40);
const updated_at = '2026-12-18T00:00:00Z';
const pull_request = {
    html_url: url,
    base: { ref: 'main' },
    merged: true,
    merge_commit_sha: sha,
    updated_at,
};
it.each([
    [PlatformType.GITHUB, { pull_request }],
    [PlatformType.FORGEJO, { pull_request }],
    [
        PlatformType.GITLAB,
        {
            object_attributes: {
                url,
                target_branch: 'main',
                action: 'merge',
                merge_commit_sha: sha,
                updated_at,
            },
        },
    ],
    [
        PlatformType.AZURE_REPOS,
        {
            resource: {
                _links: { web: { href: url } },
                targetRefName: 'refs/heads/main',
                status: 'completed',
                mergeStatus: 'succeeded',
                lastMergeCommit: { commitId: sha },
                closedDate: updated_at,
            },
        },
    ],
    [
        PlatformType.BITBUCKET,
        {
            pullrequest: {
                links: { html: { href: url } },
                destination: { branch: { name: 'main' } },
                state: 'MERGED',
                merge_commit: { hash: sha },
                updated_on: updated_at,
            },
        },
    ],
] as const)('preserves the merge identity for %s', (platform, payload) => {
    expect(scanFixEvent(payload, platform, scope, '12', 9)).toMatchObject({
        ...scope,
        host: 'git.example',
        repositoryId: '12',
        number: 9,
        branch: 'main',
        state: 'merged',
        sha,
        platform,
        url,
    });
});
it.each([
    [
        'the shortened id Bitbucket Cloud sends',
        PlatformType.BITBUCKET,
        {
            pullrequest: {
                links: { html: { href: url } },
                destination: { branch: { name: 'main' } },
                state: 'MERGED',
                merge_commit: { hash: sha.slice(0, 12) },
                updated_on: updated_at,
            },
        },
        sha.slice(0, 12),
    ],
    [
        'the last commit of a GitLab fast-forward, which makes no merge commit',
        PlatformType.GITLAB,
        {
            object_attributes: {
                url,
                target_branch: 'main',
                action: 'merge',
                state: 'merged',
                merge_commit_sha: null,
                last_commit: { id: sha },
                updated_at,
            },
        },
        sha,
    ],
] as const)('keeps %s', (_name, platform, payload, expected) => {
    expect(scanFixEvent(payload, platform, scope, '12', 9)).toMatchObject({
        state: 'merged',
        sha: expected,
    });
});
it('does not accept an unsafe link or equate a provisional merge SHA with a merge', () => {
    expect(
        scanFixEvent(
            {
                pull_request: {
                    ...pull_request,
                    html_url: 'javascript:example',
                },
            },
            PlatformType.GITHUB,
            scope,
            '12',
            9,
        ),
    ).toBeUndefined();
    expect(
        scanFixEvent(
            {
                pull_request: {
                    ...pull_request,
                    merged: false,
                    state: 'closed',
                },
            },
            PlatformType.GITHUB,
            scope,
            '12',
            9,
        ),
    ).toMatchObject({ state: 'closed', sha: '' });
});
