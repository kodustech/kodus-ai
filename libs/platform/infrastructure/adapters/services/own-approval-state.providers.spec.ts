jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    userGetCurrent: jest.fn(),
    repoListPullReviews: jest.fn(),
    issueGetCommentsAndTimeline: jest.fn(),
}));

import {
    issueGetCommentsAndTimeline,
    repoListPullReviews,
    userGetCurrent,
} from '@llamaduck/forgejo-ts';

import azureResetThenManual from '@libs/platform/domain/platformIntegrations/types/codeManagement/__fixtures__/own-approval/azure-reset-then-manual.json';
import bitbucketCloudReset from '@libs/platform/domain/platformIntegrations/types/codeManagement/__fixtures__/own-approval/bitbucket-cloud-reset.json';
import forgejoDismissals from '@libs/platform/domain/platformIntegrations/types/codeManagement/__fixtures__/own-approval/forgejo-dismissals.json';
import githubMergeBaseDismissal from '@libs/platform/domain/platformIntegrations/types/codeManagement/__fixtures__/own-approval/github-merge-base-dismissal.json';
import { PullRequestReviewState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';

import { AzureReposService } from './azureRepos/azureRepos.service';
import { BitbucketCloudService } from './bitbucket/bitbucket-cloud.service';
import { BitbucketDataCenterService } from './bitbucket/bitbucket-data-center.service';
import { BitbucketService } from './bitbucket.service';
import { ForgejoService } from './forgejo.service';
import { GithubService } from './github/github.service';
import { GitlabService } from './gitlab.service';

/**
 * #3101: each host's reader, fed what the host's API returned in a live run,
 * says whether the host took Kody's approval away on its own.
 */
const params = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'acme/api' },
    prNumber: 7,
};

const make = <T extends object>(
    cls: { prototype: T },
    overrides: Record<string, unknown>,
) => {
    const service = Object.create(cls.prototype) as T;
    for (const [key, value] of Object.entries(overrides)) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return service;
};
const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };

describe('GitHub — getOwnApprovalState', () => {
    const build = (reviews: any[], timeline: any[]) => {
        const listReviews = jest.fn();
        const listEventsForTimeline = jest.fn();
        const paginate = jest.fn(async (method: unknown) =>
            method === listReviews ? reviews : timeline,
        );
        const service = make(GithubService, {
            logger,
            getGithubAuthDetails: jest.fn().mockResolvedValue({}),
            instanceOctokit: jest.fn().mockResolvedValue({
                paginate,
                rest: {
                    pulls: { listReviews },
                    issues: { listEventsForTimeline },
                },
            }),
            getViewer: jest
                .fn()
                .mockResolvedValue({ login: 'kody-ai[bot]', id: 'BOT_1' }),
            ownerOf: () => 'acme',
        });
        return { service, paginate };
    };
    const kody = { login: 'kody-ai[bot]', node_id: 'BOT_1' };

    it('reads the stack dismissal as removed on push', async () => {
        const { service } = build(
            githubMergeBaseDismissal.reviews.map((review) => ({
                ...review,
                user: kody,
            })),
            githubMergeBaseDismissal.timeline,
        );
        await expect(
            (service as any).getOwnApprovalState(params),
        ).resolves.toBe('removed-on-push');
    });

    it('ignores another account’s dismissed approval', async () => {
        const { service, paginate } = build(
            githubMergeBaseDismissal.reviews.map((review) => ({
                ...review,
                user: { login: 'someone', node_id: 'U_2' },
            })),
            githubMergeBaseDismissal.timeline,
        );
        await expect(
            (service as any).getOwnApprovalState(params),
        ).resolves.toBe('none');
        expect(paginate).toHaveBeenCalledTimes(1);
    });

    it('answers null when GitHub cannot be read', async () => {
        const service = make(GithubService, {
            logger,
            getGithubAuthDetails: jest
                .fn()
                .mockRejectedValue(new Error('installation suspended')),
        });
        await expect(
            (service as any).getOwnApprovalState(params),
        ).resolves.toBeNull();
    });
});

describe('GitLab — getOwnApprovalState', () => {
    const build = (approvedBy: number[], notes: any[]) => {
        const all = jest.fn().mockResolvedValue(notes);
        const service = make(GitlabService, {
            logger,
            getAuthDetails: jest.fn().mockResolvedValue({}),
            instanceGitlabApi: () => ({
                MergeRequestApprovals: {
                    showConfiguration: jest.fn().mockResolvedValue({
                        approved_by: approvedBy.map((id) => ({ user: { id } })),
                    }),
                },
                Users: {
                    showCurrentUser: jest
                        .fn()
                        .mockResolvedValue({ id: 5, username: 'kody' }),
                },
                MergeRequestNotes: { all },
            }),
        });
        return { service, all };
    };

    it('reads the reset note as removed on push', async () => {
        const { service, all } = build(
            [],
            [
                {
                    id: 1,
                    system: true,
                    body: 'approved this merge request',
                    author: { id: 5 },
                    created_at: '2026-12-17T10:00:00Z',
                },
                {
                    id: 2,
                    system: true,
                    body: 'reset approvals from @kody by pushing to the branch',
                    author: { id: 9 },
                    created_at: '2026-12-17T10:01:00Z',
                },
            ],
        );
        await expect(
            (service as any).getOwnApprovalState(params),
        ).resolves.toBe('removed-on-push');
        expect(all).toHaveBeenCalledWith('repo-1', 7, {
            sort: 'asc',
            orderBy: 'created_at',
        });
    });

    it('reads a standing approval without listing the notes', async () => {
        const { service, all } = build([5], []);
        await expect(
            (service as any).getOwnApprovalState(params),
        ).resolves.toBe('approved');
        expect(all).not.toHaveBeenCalled();
    });
});

describe('Azure Repos — getOwnApprovalState', () => {
    it('reads the policy reset as removed on push', async () => {
        const threads = azureResetThenManual.threads;
        const resetAt = threads.findIndex(
            (thread) =>
                thread.properties.CodeReviewThreadType.$value ===
                'ResetMultipleVotes',
        );
        const service = make(AzureReposService, {
            logger,
            getAuthDetails: jest
                .fn()
                .mockResolvedValue({ orgName: 'acme', token: 't' }),
            getProjectIdFromRepository: jest.fn().mockResolvedValue('p-1'),
            azureReposRequestHelper: {
                getAuthenticatedUserId: jest
                    .fn()
                    .mockResolvedValue('kody-identity'),
                getListOfPullRequestReviewers: jest
                    .fn()
                    .mockResolvedValue([{ id: 'kody-identity', vote: 0 }]),
                getPullRequestComments: jest
                    .fn()
                    .mockResolvedValue(threads.slice(0, resetAt + 1)),
            },
        });
        await expect(
            (service as any).getOwnApprovalState(params),
        ).resolves.toBe('removed-on-push');
    });
});

describe('Bitbucket Cloud', () => {
    const build = (participants: any[]) => {
        const api = {
            users: {
                getAuthedUser: jest
                    .fn()
                    .mockResolvedValue({ data: { uuid: '{kody}' } }),
            },
            pullrequests: {
                get: jest.fn().mockResolvedValue({ data: { participants } }),
                listActivities: jest.fn().mockResolvedValue({
                    data: { values: bitbucketCloudReset.activities },
                }),
            },
        };
        const service = make(BitbucketCloudService, {
            logger,
            getAuthDetails: jest.fn().mockResolvedValue({}),
            getWorkspaceFromRepository: jest.fn().mockResolvedValue('ws'),
            instanceBitbucketApi: () => api,
            getPaginatedResults: async (_api: unknown, res: any) =>
                res.data.values,
        });
        return { service, api };
    };

    it('reads the approval a reset left in the activity as removed on push', async () => {
        const { service } = build([]);
        await expect(
            (service as any).getOwnApprovalState(params),
        ).resolves.toBe('removed-on-push');
    });

    // The activity still lists the approval a reset took away: the PR was
    // read as approved, so Kody never approved it again.
    it('reads the review state from the participants, not the activity', async () => {
        const { service, api } = build([]);
        await expect(
            (service as any).getReviewStatusByPullRequest(params),
        ).resolves.toBe(PullRequestReviewState.NONE);
        expect(api.pullrequests.listActivities).not.toHaveBeenCalled();
    });

    it.each([
        [{ approved: true }, PullRequestReviewState.APPROVED],
        [
            { approved: false, state: 'changes_requested' },
            PullRequestReviewState.CHANGES_REQUESTED,
        ],
        [{ approved: false, state: null }, PullRequestReviewState.NONE],
    ])('reads participant %o as %s', async (participant, expected) => {
        const { service } = build([
            { user: { uuid: '{someone}' }, approved: true },
            { user: { uuid: '{kody}' }, ...participant },
        ]);
        await expect(
            (service as any).getReviewStatusByPullRequest(params),
        ).resolves.toBe(expected);
    });
});

describe('Bitbucket — the router', () => {
    it('answers null on Data Center, whose history cannot tell', async () => {
        const service = make(BitbucketService, {
            getImplementation: jest
                .fn()
                .mockResolvedValue(
                    Object.create(BitbucketDataCenterService.prototype),
                ),
        });
        await expect(
            (service as any).getOwnApprovalState(params),
        ).resolves.toBeNull();
    });
});

describe('Forgejo — getOwnApprovalState', () => {
    const build = () =>
        make(ForgejoService, {
            logger,
            getAuthDetails: jest.fn().mockResolvedValue({}),
            extractRepoInfo: () => ({ owner: 'alice', repo: 'r' }),
            createForgejoClient: () => ({}),
            paginate: async (fetchPage: (p: number, l: number) => unknown) =>
                fetchPage(1, 50),
        });

    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(userGetCurrent).mockResolvedValue({
            data: { id: 2 },
        } as any);
        jest.mocked(issueGetCommentsAndTimeline).mockResolvedValue({
            data: forgejoDismissals.timeline,
        } as any);
    });

    it('reads the review a push dismissed as removed on push', async () => {
        jest.mocked(repoListPullReviews).mockResolvedValue({
            data: forgejoDismissals.reviews.filter((review) => review.id <= 3),
        } as any);
        await expect(
            (build() as any).getOwnApprovalState(params),
        ).resolves.toBe('removed-on-push');
    });

    it('reads a standing approval without the timeline', async () => {
        jest.mocked(repoListPullReviews).mockResolvedValue({
            data: forgejoDismissals.reviews,
        } as any);
        await expect(
            (build() as any).getOwnApprovalState(params),
        ).resolves.toBe('approved');
        expect(issueGetCommentsAndTimeline).not.toHaveBeenCalled();
    });
});
