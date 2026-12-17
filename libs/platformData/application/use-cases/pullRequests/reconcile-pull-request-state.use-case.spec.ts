import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';

import {
    PULL_REQUEST_STATE_RECHECK_MS,
    ReconcilePullRequestStateUseCase,
    terminalStateOf,
} from './reconcile-pull-request-state.use-case';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const ORG_TEAM = { organizationId: 'org-1', teamId: 'team-1' };
const READ_AT = new Date('2026-12-16T11:00:00.000Z');

describe('terminalStateOf', () => {
    it('reads a GitHub merge from merged_at (its state is only "closed")', () => {
        expect(
            terminalStateOf(
                {
                    state: PullRequestState.CLOSED,
                    merged_at: '2026-12-09T13:00:00Z',
                    closed_at: '2026-12-09T13:00:00Z',
                },
                NOW,
            ),
        ).toEqual({ merged: true, closedAt: '2026-12-09T13:00:00Z' });
    });

    it('reads a merged state without a merge date as merged', () => {
        expect(
            terminalStateOf(
                {
                    state: PullRequestState.MERGED,
                    merged_at: '',
                    closed_at: '',
                },
                NOW,
            ),
        ).toEqual({ merged: true, closedAt: NOW.toISOString() });
    });

    it('reads a close without merge as closed, not merged', () => {
        expect(
            terminalStateOf(
                {
                    state: PullRequestState.CLOSED,
                    merged_at: '',
                    closed_at: '2026-12-10T00:00:00Z',
                },
                NOW,
            ),
        ).toEqual({ merged: false, closedAt: '2026-12-10T00:00:00Z' });
    });

    it('says nothing for an open PR or a state the adapter did not map', () => {
        for (const state of [PullRequestState.OPENED, PullRequestState.ALL]) {
            expect(
                terminalStateOf({ state, merged_at: '', closed_at: '' }, NOW),
            ).toBeNull();
        }
    });
});

describe('ReconcilePullRequestStateUseCase', () => {
    const repositories = [
        { id: 'repo-a', name: 'a' },
        { id: 'repo-b', name: 'b' },
    ];

    const build = (remote: Record<string, any>) => {
        const pullRequestsRepository = {
            findOpenPullRequestsToReconcile: jest.fn().mockResolvedValue([
                {
                    number: 1,
                    repositoryId: 'repo-a',
                    observedUpdatedAt: READ_AT,
                },
                { number: 2, repositoryId: 'repo-a' },
                { number: 3, repositoryId: 'repo-b' },
                { number: 4, repositoryId: 'repo-b' },
            ]),
            closeReconciledPullRequest: jest.fn().mockResolvedValue(true),
            markPullRequestStateChecked: jest.fn().mockResolvedValue(undefined),
        };
        const integrationConfigService = {
            findIntegrationConfigFormatted: jest
                .fn()
                .mockResolvedValue(repositories),
        };
        const codeManagementService = {
            getPullRequest: jest.fn(async ({ prNumber }) => {
                const answer = remote[prNumber];
                if (answer instanceof Error) throw answer;
                return answer ?? null;
            }),
        };
        const useCase = new ReconcilePullRequestStateUseCase(
            pullRequestsRepository as any,
            integrationConfigService as any,
            codeManagementService as any,
        );
        return {
            useCase,
            pullRequestsRepository,
            codeManagementService,
        };
    };

    it('closes the PRs the provider reports closed and records the check on the rest', async () => {
        const { useCase, pullRequestsRepository, codeManagementService } =
            build({
                1: {
                    state: PullRequestState.CLOSED,
                    merged_at: '2026-12-09T13:00:00Z',
                    closed_at: '2026-12-09T13:00:00Z',
                },
                2: {
                    state: PullRequestState.OPENED,
                    merged_at: '',
                    closed_at: '',
                },
                3: null,
                4: new Error('boom'),
            });

        const outcome = await useCase.execute({
            organizationAndTeamData: ORG_TEAM,
            limit: 50,
            now: NOW,
        });

        expect(outcome).toEqual({
            checked: 4,
            closed: 1,
            merged: 1,
            unreachable: 2,
            unknown: 0,
            mismatched: 0,
        });
        expect(
            pullRequestsRepository.findOpenPullRequestsToReconcile,
        ).toHaveBeenCalledWith(
            'org-1',
            ['repo-a', 'repo-b'],
            new Date(NOW.getTime() - PULL_REQUEST_STATE_RECHECK_MS),
            50,
        );
        // The provider is asked with the repository the integration holds.
        expect(codeManagementService.getPullRequest).toHaveBeenCalledWith({
            organizationAndTeamData: ORG_TEAM,
            repository: repositories[0],
            prNumber: 1,
            stateOnly: true,
        });
        expect(
            pullRequestsRepository.closeReconciledPullRequest,
        ).toHaveBeenCalledTimes(1);
        expect(
            pullRequestsRepository.closeReconciledPullRequest,
        ).toHaveBeenCalledWith('org-1', 'repo-a', 1, {
            merged: true,
            closedAt: '2026-12-09T13:00:00Z',
            checkedAt: NOW,
            observedUpdatedAt: READ_AT,
        });
        // Provider calls run concurrently: the order inside a repository is
        // not fixed, the set is.
        const marked =
            pullRequestsRepository.markPullRequestStateChecked.mock.calls.map(
                ([org, repositoryId, numbers, at]) => [
                    org,
                    repositoryId,
                    [...numbers].sort(),
                    at,
                ],
            );
        expect(marked).toEqual([
            ['org-1', 'repo-a', [2], NOW],
            ['org-1', 'repo-b', [3, 4], NOW],
        ]);
    });

    it('does not count a close a webhook stored first', async () => {
        const { useCase, pullRequestsRepository } = build({
            1: {
                state: PullRequestState.CLOSED,
                merged_at: '',
                closed_at: 'x',
            },
        });
        pullRequestsRepository.findOpenPullRequestsToReconcile.mockResolvedValue(
            [{ number: 1, repositoryId: 'repo-a' }],
        );
        pullRequestsRepository.closeReconciledPullRequest.mockResolvedValue(
            false,
        );

        const outcome = await useCase.execute({
            organizationAndTeamData: ORG_TEAM,
            limit: 50,
            now: NOW,
        });

        expect(outcome.closed).toBe(0);
        expect(
            pullRequestsRepository.markPullRequestStateChecked,
        ).toHaveBeenCalledWith('org-1', 'repo-a', [1], NOW);
    });

    it('counts a state the adapter did not map apart, closes nothing and still records the check', async () => {
        const { useCase, pullRequestsRepository } = build({
            1: { state: PullRequestState.ALL, merged_at: '', closed_at: '' },
        });
        pullRequestsRepository.findOpenPullRequestsToReconcile.mockResolvedValue(
            [{ number: 1, repositoryId: 'repo-a' }],
        );

        const outcome = await useCase.execute({
            organizationAndTeamData: ORG_TEAM,
            limit: 50,
            now: NOW,
        });

        expect(outcome).toEqual({
            checked: 1,
            closed: 0,
            merged: 0,
            unreachable: 0,
            unknown: 1,
            mismatched: 0,
        });
        expect(
            pullRequestsRepository.closeReconciledPullRequest,
        ).not.toHaveBeenCalled();
        expect(
            pullRequestsRepository.markPullRequestStateChecked,
        ).toHaveBeenCalledWith('org-1', 'repo-a', [1], NOW);
    });

    it('stores nothing when the provider answered about another repository', async () => {
        const { useCase, pullRequestsRepository } = build({
            1: {
                state: PullRequestState.MERGED,
                merged_at: '2026-12-09T13:00:00Z',
                closed_at: '2026-12-09T13:00:00Z',
                base: { repo: { id: 'repo-b' } },
            },
        });
        pullRequestsRepository.findOpenPullRequestsToReconcile.mockResolvedValue(
            [{ number: 1, repositoryId: 'repo-a' }],
        );

        const outcome = await useCase.execute({
            organizationAndTeamData: ORG_TEAM,
            limit: 50,
            now: NOW,
        });

        expect(outcome).toEqual({
            checked: 1,
            closed: 0,
            merged: 0,
            unreachable: 0,
            unknown: 0,
            mismatched: 1,
        });
        expect(
            pullRequestsRepository.closeReconciledPullRequest,
        ).not.toHaveBeenCalled();
    });

    it('closes when the answer names the same repository in another format', async () => {
        const { useCase, pullRequestsRepository } = build({
            1: {
                state: PullRequestState.MERGED,
                merged_at: '2026-12-09T13:00:00Z',
                closed_at: '2026-12-09T13:00:00Z',
                base: { repo: { id: '{REPO-A}' } },
            },
        });
        pullRequestsRepository.findOpenPullRequestsToReconcile.mockResolvedValue(
            [{ number: 1, repositoryId: 'repo-a' }],
        );

        const outcome = await useCase.execute({
            organizationAndTeamData: ORG_TEAM,
            limit: 50,
            now: NOW,
        });

        expect(outcome.closed).toBe(1);
    });

    it('asks nothing when the team has no repositories', async () => {
        const { useCase, pullRequestsRepository } = build({});
        (
            useCase as any
        ).integrationConfigService.findIntegrationConfigFormatted.mockResolvedValue(
            null,
        );

        await useCase.execute({
            organizationAndTeamData: ORG_TEAM,
            limit: 50,
            now: NOW,
        });

        expect(
            pullRequestsRepository.findOpenPullRequestsToReconcile,
        ).not.toHaveBeenCalled();
    });
});
