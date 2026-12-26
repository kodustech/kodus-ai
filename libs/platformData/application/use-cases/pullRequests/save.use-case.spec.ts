import { SavePullRequestUseCase } from './save.use-case';
import { PlatformType } from '@libs/core/domain/enums';

/**
 * Mutation-killing tests for the two deterministic private predicates in
 * SavePullRequestUseCase:
 *
 *   - isValidPullRequestAction: OR-chain over four payload shapes plus a
 *     BITBUCKET platform short-circuit.
 *   - shouldFetchFilesAndCommits: multi-provider decision whether to fetch
 *     fresh files/commits from the Git API.
 *
 * Both are pure and touch none of the constructor deps, so the use-case is
 * built with inert `{} as any` stubs and the methods are reached via
 * `(useCase as any).method(...)`.
 */
describe('SavePullRequestUseCase deterministic predicates', () => {
    let useCase: SavePullRequestUseCase;

    beforeEach(() => {
        // None of the four constructor deps are used by the target methods.
        useCase = new SavePullRequestUseCase({} as any, {} as any, {} as any);
    });

    const isValid = (payload: any, platformType: PlatformType) =>
        (useCase as any).isValidPullRequestAction({ payload, platformType });

    const shouldFetch = (payload: any, platformType: PlatformType) =>
        (useCase as any).shouldFetchFilesAndCommits(payload, platformType);

    describe('isValidPullRequestAction', () => {
        // Exact valid-action membership. Each string must independently make
        // the predicate true so removing any array member is caught.
        const validTopLevelActions = [
            'opened',
            'closed',
            'synchronize',
            'synchronized',
            'review_requested',
            'review_request_removed',
            'assigned',
            'unassigned',
            'active',
            'completed',
            'ready_for_review',
        ];

        it.each(validTopLevelActions)(
            'returns true when payload.action is the valid action "%s" (non-bitbucket)',
            (action) => {
                expect(isValid({ action }, PlatformType.GITHUB)).toBe(true);
            },
        );

        const validObjectActions = ['open', 'close', 'merge', 'update'];

        it.each(validObjectActions)(
            'returns true when object_attributes.action is the valid object action "%s"',
            (action) => {
                expect(
                    isValid(
                        { object_attributes: { action } },
                        PlatformType.GITLAB,
                    ),
                ).toBe(true);
            },
        );

        it('isolates the object_attributes.action clause (only that clause true)', () => {
            // 'update' is NOT a valid top-level action, so this can only pass
            // through the object_attributes branch.
            expect(
                isValid(
                    {
                        action: 'update',
                        object_attributes: { action: 'update' },
                    },
                    PlatformType.GITHUB,
                ),
            ).toBe(true);
            // Same key value at top level alone is invalid.
            expect(isValid({ action: 'update' }, PlatformType.GITHUB)).toBe(
                false,
            );
        });

        it('returns true only via the resource.status clause', () => {
            expect(
                isValid(
                    { resource: { status: 'active' } },
                    PlatformType.GITHUB,
                ),
            ).toBe(true);
            // Azure abandons a PR with resource.status 'abandoned' (#2060).
            expect(
                isValid(
                    { resource: { status: 'abandoned' } },
                    PlatformType.AZURE_REPOS,
                ),
            ).toBe(true);
            // A status not in validActions must not pass.
            expect(
                isValid(
                    { resource: { status: 'notARealStatus' } },
                    PlatformType.GITHUB,
                ),
            ).toBe(false);
        });

        it('returns true only via the resource.pullRequest.status clause', () => {
            expect(
                isValid(
                    { resource: { pullRequest: { status: 'completed' } } },
                    PlatformType.GITHUB,
                ),
            ).toBe(true);
            expect(
                isValid(
                    { resource: { pullRequest: { status: 'nope' } } },
                    PlatformType.GITHUB,
                ),
            ).toBe(false);
        });

        it('returns true for BITBUCKET regardless of an otherwise-invalid payload', () => {
            expect(isValid({ action: 'garbage' }, PlatformType.BITBUCKET)).toBe(
                true,
            );
        });

        it('returns false for a non-bitbucket platform with an invalid payload', () => {
            expect(isValid({ action: 'garbage' }, PlatformType.GITHUB)).toBe(
                false,
            );
            expect(isValid({ action: 'garbage' }, PlatformType.GITLAB)).toBe(
                false,
            );
        });

        it('returns false for an empty payload on a non-bitbucket platform', () => {
            expect(isValid({}, PlatformType.GITHUB)).toBe(false);
        });

        it('does not treat a valid top-level action as a valid object action', () => {
            // 'opened' is valid at top level but NOT in validObjectActions.
            expect(
                isValid(
                    { object_attributes: { action: 'opened' } },
                    PlatformType.GITHUB,
                ),
            ).toBe(false);
        });
    });

    describe('shouldFetchFilesAndCommits', () => {
        const githubFetchActions = [
            'opened',
            'synchronize',
            'synchronized',
            'ready_for_review',
        ];

        it.each(githubFetchActions)(
            'returns true for GitHub fetch action "%s"',
            (action) => {
                expect(shouldFetch({ action }, PlatformType.GITHUB)).toBe(true);
            },
        );

        it('returns false for a GitHub action outside the fetch set', () => {
            // 'closed' is a valid PR action but must NOT trigger a fetch.
            expect(shouldFetch({ action: 'closed' }, PlatformType.GITHUB)).toBe(
                false,
            );
            expect(
                shouldFetch({ action: 'assigned' }, PlatformType.GITHUB),
            ).toBe(false);
        });

        it('returns true for GitLab object action "open"', () => {
            expect(
                shouldFetch(
                    { object_attributes: { action: 'open' } },
                    PlatformType.GITLAB,
                ),
            ).toBe(true);
        });

        it('returns true for GitLab "update" when last_commit.id differs from oldrev', () => {
            expect(
                shouldFetch(
                    {
                        object_attributes: {
                            action: 'update',
                            last_commit: { id: 'newsha' },
                            oldrev: 'oldsha',
                        },
                    },
                    PlatformType.GITLAB,
                ),
            ).toBe(true);
        });

        it('returns false for GitLab "update" when last_commit.id equals oldrev', () => {
            expect(
                shouldFetch(
                    {
                        object_attributes: {
                            action: 'update',
                            last_commit: { id: 'samesha' },
                            oldrev: 'samesha',
                        },
                    },
                    PlatformType.GITLAB,
                ),
            ).toBe(false);
        });

        it('returns false for GitLab "update" when oldrev is missing', () => {
            expect(
                shouldFetch(
                    {
                        object_attributes: {
                            action: 'update',
                            last_commit: { id: 'newsha' },
                        },
                    },
                    PlatformType.GITLAB,
                ),
            ).toBe(false);
        });

        it('returns false for GitLab "update" when last_commit.id is missing', () => {
            expect(
                shouldFetch(
                    {
                        object_attributes: {
                            action: 'update',
                            oldrev: 'oldsha',
                        },
                    },
                    PlatformType.GITLAB,
                ),
            ).toBe(false);
        });

        it('returns false for a GitLab object action outside the fetch set', () => {
            expect(
                shouldFetch(
                    { object_attributes: { action: 'close' } },
                    PlatformType.GITLAB,
                ),
            ).toBe(false);
        });

        it('returns true when Azure resource.status is "active"', () => {
            expect(
                shouldFetch(
                    { resource: { status: 'active' } },
                    PlatformType.AZURE_REPOS,
                ),
            ).toBe(true);
        });

        it('returns true when Azure resource.pullRequest.status is "active"', () => {
            expect(
                shouldFetch(
                    { resource: { pullRequest: { status: 'active' } } },
                    PlatformType.AZURE_REPOS,
                ),
            ).toBe(true);
        });

        it('returns false when Azure resource status is not "active"', () => {
            expect(
                shouldFetch(
                    { resource: { status: 'completed' } },
                    PlatformType.AZURE_REPOS,
                ),
            ).toBe(false);
            expect(
                shouldFetch(
                    { resource: { pullRequest: { status: 'completed' } } },
                    PlatformType.AZURE_REPOS,
                ),
            ).toBe(false);
        });

        it('always returns true for BITBUCKET (conservative fallback)', () => {
            // New-PR shape.
            expect(
                shouldFetch(
                    { pullrequest: { state: 'OPEN' } },
                    PlatformType.BITBUCKET,
                ),
            ).toBe(true);
            // Push-with-changes shape.
            expect(
                shouldFetch(
                    { push: { changes: [{}] } },
                    PlatformType.BITBUCKET,
                ),
            ).toBe(true);
            // Neither shape matches, but Bitbucket still fetches to be safe.
            expect(shouldFetch({}, PlatformType.BITBUCKET)).toBe(true);
        });

        it('returns false for a non-fetch event on a non-bitbucket platform', () => {
            expect(shouldFetch({ action: 'closed' }, PlatformType.GITHUB)).toBe(
                false,
            );
            expect(shouldFetch({}, PlatformType.GITHUB)).toBe(false);
            expect(shouldFetch({}, PlatformType.GITLAB)).toBe(false);
        });
    });
});

describe('SavePullRequestUseCase on Forgejo saves under the instance that sent the webhook', () => {
    // Forgejo numbers repositories per instance: repository 26 is
    // alpha/app on git.alpha.example and beta/api on git.beta.example.
    const forgejoConfig = (org: string, host: string, name: string) => ({
        team: { uuid: `team-${org}`, organization: { uuid: `org-${org}` } },
        integration: { authIntegration: { authDetails: { host } } },
        configValue: [{ id: '26', name }],
    });
    const openedPayload = {
        action: 'opened',
        number: 7,
        pull_request: {
            number: 7,
            title: 'Add feature Y',
            user: { id: 303, login: 'fj-user' },
            head: { ref: 'feat/y', sha: 'def456' },
            base: { ref: 'main' },
            html_url: 'https://git.beta.example/beta/api/pulls/7',
        },
        repository: {
            id: 26,
            name: 'api',
            full_name: 'beta/api',
            html_url: 'https://git.beta.example/beta/api',
        },
    };

    const makeUseCase = (configs: unknown[]) => {
        const integrationConfigService = {
            findIntegrationConfigWithTeams: jest
                .fn()
                .mockResolvedValue(configs),
        };
        const pullRequestsService = {
            aggregateAndSaveDataStructure: jest.fn().mockResolvedValue({}),
        };
        const codeManagement = {
            getFilesByPullRequestId: jest.fn().mockResolvedValue([]),
            getCommitsForPullRequestForCodeReview: jest
                .fn()
                .mockResolvedValue([]),
        };
        const useCase = new SavePullRequestUseCase(
            integrationConfigService as any,
            pullRequestsService as any,
            codeManagement as any,
        );
        return { useCase, codeManagement, pullRequestsService };
    };

    it('reads the pull request with the integration on the sending instance', async () => {
        const { useCase, codeManagement } = makeUseCase([
            forgejoConfig('alpha', 'https://git.alpha.example', 'alpha/app'),
            forgejoConfig('beta', 'https://git.beta.example', 'beta/api'),
        ]);

        await useCase.execute({
            payload: openedPayload,
            platformType: PlatformType.FORGEJO,
            event: 'pull_request',
        });

        expect(codeManagement.getFilesByPullRequestId).toHaveBeenCalledWith(
            expect.objectContaining({
                organizationAndTeamData: {
                    organizationId: 'org-beta',
                    teamId: 'team-beta',
                },
            }),
            PlatformType.FORGEJO,
        );
    });

    it('saves nothing when only another instance has the repository id', async () => {
        const { useCase, codeManagement, pullRequestsService } = makeUseCase([
            forgejoConfig('alpha', 'https://git.alpha.example', 'alpha/app'),
        ]);

        const saved = await useCase.execute({
            payload: openedPayload,
            platformType: PlatformType.FORGEJO,
            event: 'pull_request',
        });

        expect(saved).toBeNull();
        expect(codeManagement.getFilesByPullRequestId).not.toHaveBeenCalled();
        expect(
            pullRequestsService.aggregateAndSaveDataStructure,
        ).not.toHaveBeenCalled();
    });
});

describe('SavePullRequestUseCase on GitLab saves under the instance that sent the webhook', () => {
    // GitLab numbers projects per instance: project 9 is acme/web-shop on
    // gitlab-a.example and globex/billing-api on gitlab-b.example.
    const gitlabConfig = (org: string, httpUrl: string, name: string) => ({
        team: { uuid: `team-${org}`, organization: { uuid: `org-${org}` } },
        integration: { authIntegration: { authDetails: {} } },
        configValue: [{ id: '9', name, http_url: httpUrl }],
    });
    const fromB = gitlabConfig(
        'b',
        'https://gitlab-b.example/globex/billing-api.git',
        'globex/billing-api',
    );
    const onA = gitlabConfig(
        'a',
        'https://gitlab-a.example/acme/web-shop.git',
        'acme/web-shop',
    );
    // An update with no new commit: saved without reading files, the path
    // that every MR event of the other server took.
    const updatedPayload = {
        object_kind: 'merge_request',
        user: { id: 11, username: 'dev-b' },
        project: {
            id: 9,
            name: 'billing-api',
            path_with_namespace: 'globex/billing-api',
            web_url: 'https://gitlab-b.example/globex/billing-api',
            git_http_url: 'https://gitlab-b.example/globex/billing-api.git',
        },
        repository: {
            name: 'billing-api',
            url: 'git@gitlab-b.example:globex/billing-api.git',
            homepage: 'https://gitlab-b.example/globex/billing-api',
        },
        object_attributes: {
            iid: 4242,
            title: 'Billing export',
            action: 'update',
            state: 'opened',
            source_branch: 'feat/export',
            target_branch: 'main',
            url: 'https://gitlab-b.example/globex/billing-api/-/merge_requests/4242',
            last_commit: { id: 'abc' },
            oldrev: 'abc',
            author_id: 11,
            target: { path_with_namespace: 'globex/billing-api' },
            source: { path_with_namespace: 'globex/billing-api' },
        },
    };

    const makeUseCase = (configs: unknown[]) => {
        const integrationConfigService = {
            findIntegrationConfigWithTeams: jest
                .fn()
                .mockResolvedValue(configs),
        };
        const pullRequestsService = {
            aggregateAndSaveDataStructure: jest.fn().mockResolvedValue({}),
        };
        const codeManagement = {
            resolveMrAuthorFromWebhookPayload: jest
                .fn()
                .mockResolvedValue(null),
            getFilesByPullRequestId: jest.fn().mockResolvedValue([]),
            getCommitsForPullRequestForCodeReview: jest
                .fn()
                .mockResolvedValue([]),
        };
        const useCase = new SavePullRequestUseCase(
            integrationConfigService as any,
            pullRequestsService as any,
            codeManagement as any,
        );
        return {
            useCase,
            codeManagement,
            pullRequestsService,
            integrationConfigService,
        };
    };

    it('saves under the organization whose config is on the sending server, even when another server is found first', async () => {
        const { useCase, pullRequestsService } = makeUseCase([onA, fromB]);

        await useCase.execute({
            payload: updatedPayload,
            platformType: PlatformType.GITLAB,
            event: 'Merge Request Hook',
        });

        expect(
            pullRequestsService.aggregateAndSaveDataStructure,
        ).toHaveBeenCalledTimes(1);
        expect(
            pullRequestsService.aggregateAndSaveDataStructure.mock.calls[0][6],
        ).toEqual({ organizationId: 'org-b', teamId: 'team-b' });
    });

    it("saves under the team the handler's context resolved, not the first config", async () => {
        // The same project connected in two workspaces: the review runs for
        // the team with an active code review automation, which is not the
        // most recently updated config.
        const alsoB = gitlabConfig(
            'b2',
            'https://gitlab-b.example/globex/billing-api.git',
            'globex/billing-api',
        );
        const { useCase, pullRequestsService, integrationConfigService } =
            makeUseCase([fromB, alsoB]);

        await useCase.execute({
            payload: updatedPayload,
            platformType: PlatformType.GITLAB,
            event: 'Merge Request Hook',
            organizationAndTeamData: {
                organizationId: 'org-b2',
                teamId: 'team-b2',
            },
        });

        expect(
            pullRequestsService.aggregateAndSaveDataStructure.mock.calls[0][6],
        ).toEqual({ organizationId: 'org-b2', teamId: 'team-b2' });
        expect(
            integrationConfigService.findIntegrationConfigWithTeams,
        ).not.toHaveBeenCalled();
    });

    it('saves nothing when only another server has the project id', async () => {
        const { useCase, codeManagement, pullRequestsService } = makeUseCase([
            onA,
        ]);

        const saved = await useCase.execute({
            payload: updatedPayload,
            platformType: PlatformType.GITLAB,
            event: 'Merge Request Hook',
        });

        expect(saved).toBeNull();
        expect(
            codeManagement.resolveMrAuthorFromWebhookPayload,
        ).not.toHaveBeenCalled();
        expect(
            pullRequestsService.aggregateAndSaveDataStructure,
        ).not.toHaveBeenCalled();
    });
});

describe('SavePullRequestUseCase queues the check of a scan fix', () => {
    const run = async (updateOne: jest.Mock) => {
        const useCase = new SavePullRequestUseCase(
            {
                findIntegrationConfigWithTeams: jest.fn().mockResolvedValue([
                    {
                        team: { uuid: 't', organization: { uuid: 'o' } },
                        integration: { authIntegration: { authDetails: {} } },
                        configValue: [{ id: '12', name: 'acme/app' }],
                    },
                ]),
            } as any,
            {
                aggregateAndSaveDataStructure: jest.fn().mockResolvedValue({}),
            } as any,
            {
                getFilesByPullRequestId: jest.fn().mockResolvedValue([]),
                getCommitsForPullRequestForCodeReview: jest
                    .fn()
                    .mockResolvedValue([]),
            } as any,
            { updateOne } as any,
        );
        await useCase.execute({
            payload: {
                action: 'closed',
                repository: { id: 12, name: 'app', full_name: 'acme/app' },
                pull_request: {
                    number: 9,
                    title: 'Fix',
                    html_url: 'https://github.com/acme/app/pull/9',
                    user: { id: 1, login: 'dev' },
                    head: { ref: 'fix', sha: 'a'.repeat(40) },
                    base: { ref: 'main' },
                    merged: true,
                    state: 'closed',
                    merge_commit_sha: 'b'.repeat(40),
                    updated_at: '2026-12-18T00:00:00Z',
                },
            },
            platformType: PlatformType.GITHUB,
            event: 'pull_request',
        });
        return updateOne.mock.calls;
    };

    it('writes a merge that lost the insert to an event that arrived with it', async () => {
        const calls = await run(
            jest
                .fn()
                .mockRejectedValueOnce(
                    Object.assign(new Error('E11000'), { code: 11000 }),
                )
                .mockResolvedValue({}),
        );
        expect(calls).toHaveLength(2);
        expect(calls.map(([, , options]) => options.upsert)).toEqual([
            true,
            false,
        ]);
        // One job, by its own id, and never over a merge already stored.
        expect(calls[0][0]).toEqual({
            _id: expect.stringMatching(/^[0-9a-f]{64}$/),
            state: { $ne: 'merged' },
        });
        expect(calls[1][0]).toEqual(calls[0][0]);
        expect(calls[1][1]).toEqual(calls[0][1]);
        expect(calls[1][1].$set).toMatchObject({
            organizationId: 'o',
            teamId: 't',
            platform: PlatformType.GITHUB,
            host: 'github.com',
            repositoryId: '12',
            number: 9,
            state: 'merged',
        });
    });
});
