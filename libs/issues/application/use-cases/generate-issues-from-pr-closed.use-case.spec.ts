import { Test, TestingModule } from '@nestjs/testing';
import { GenerateIssuesFromPrClosedUseCase } from './generate-issues-from-pr-closed.use-case';
import { KODY_ISSUES_MANAGEMENT_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/KodyIssuesManagement.contract';
import { PULL_REQUESTS_SERVICE_TOKEN } from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { INTEGRATION_CONFIG_SERVICE_TOKEN } from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';

// -- Fixtures: GitLab webhook payload --
const gitlabMergePayload = {
    object_attributes: {
        iid: 42,
        title: 'Fix bug in auth',
        description: 'Fixes login issue',
        source_branch: 'fix/auth',
        target_branch: 'main',
        action: 'merge',
        state: 'merged',
        url: 'https://gitlab.example.com/org/repo/-/merge_requests/42',
        draft: false,
        labels: [],
        source: { path_with_namespace: 'org/repo' },
        target: {
            path_with_namespace: 'org/repo',
            default_branch: 'main',
        },
    },
    user: { id: 101, name: 'dev-user', username: 'devuser' },
    project: {
        id: 999,
        name: 'repo',
        path: 'repo',
        path_with_namespace: 'org/repo',
        web_url: 'https://gitlab.example.com/org/repo',
    },
    repository: {
        name: 'repo',
        url: 'https://gitlab.example.com/org/repo.git',
    },
    assignees: [],
    reviewers: [],
};

// -- Fixtures: GitHub webhook payload --
const githubMergePayload = {
    action: 'closed',
    pull_request: {
        number: 55,
        title: 'Add feature X',
        body: 'Implements feature X',
        user: { id: 202, login: 'gh-user' },
        head: {
            ref: 'feat/x',
            sha: 'abc123',
            repo: { full_name: 'org/repo' },
        },
        base: {
            ref: 'main',
            repo: { full_name: 'org/repo' },
        },
        html_url: 'https://github.com/org/repo/pull/55',
        draft: false,
        merged: true,
    },
    repository: {
        id: 888,
        name: 'repo',
        full_name: 'org/repo',
        default_branch: 'main',
        language: 'TypeScript',
        html_url: 'https://github.com/org/repo',
    },
};

const mockIntegrationConfig = {
    team: {
        uuid: 'team-uuid',
        organization: { uuid: 'org-uuid' },
    },
};

const mockPrFiles = [
    {
        filename: 'src/auth.ts',
        suggestions: [
            {
                id: 'sug-1',
                relevantFile: 'src/auth.ts',
                suggestionContent: 'Add null check',
            },
        ],
    },
];

describe('GenerateIssuesFromPrClosedUseCase (cloud mode)', () => {
    let useCase: GenerateIssuesFromPrClosedUseCase;
    let kodyIssuesManagementServiceMock: any;
    let pullRequestServiceMock: any;
    let integrationConfigServiceMock: any;

    beforeEach(async () => {
        kodyIssuesManagementServiceMock = {
            processClosedPr: jest.fn().mockResolvedValue(undefined),
            clearIssuesCache: jest.fn().mockResolvedValue(undefined),
        };

        pullRequestServiceMock = {
            findByNumberAndRepositoryName: jest.fn(),
        };

        integrationConfigServiceMock = {
            findIntegrationConfigWithTeams: jest.fn(),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                GenerateIssuesFromPrClosedUseCase,
                {
                    provide: KODY_ISSUES_MANAGEMENT_SERVICE_TOKEN,
                    useValue: kodyIssuesManagementServiceMock,
                },
                {
                    provide: PULL_REQUESTS_SERVICE_TOKEN,
                    useValue: pullRequestServiceMock,
                },
                {
                    provide: INTEGRATION_CONFIG_SERVICE_TOKEN,
                    useValue: integrationConfigServiceMock,
                },
            ],
        }).compile();

        useCase = module.get<GenerateIssuesFromPrClosedUseCase>(
            GenerateIssuesFromPrClosedUseCase,
        );
    });

    describe('GitLab - successful issue generation', () => {
        beforeEach(() => {
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [mockIntegrationConfig],
            );
            pullRequestServiceMock.findByNumberAndRepositoryName.mockResolvedValue(
                { files: mockPrFiles },
            );
        });

        it('should call processClosedPr with correct params when GitLab MR is merged', async () => {
            await useCase.execute({
                payload: gitlabMergePayload,
                platformType: PlatformType.GITLAB,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    organizationAndTeamData: {
                        organizationId: 'org-uuid',
                        teamId: 'team-uuid',
                    },
                    repository: expect.objectContaining({
                        id: '999',
                        name: 'repo',
                        platform: PlatformType.GITLAB,
                    }),
                    // The author's git id drives the permission check downstream.
                    pullRequest: expect.objectContaining({
                        user: gitlabMergePayload.user,
                    }),
                    prFiles: mockPrFiles,
                }),
            );
        });

        it("carries the PR's instance, and the team of the config listing the repository on it", async () => {
            const payloadHost = new URL(
                gitlabMergePayload.project.web_url,
            ).host.toLowerCase();
            // Two servers each list a project 999; the most recent config is
            // the other server's.
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [
                    {
                        team: {
                            uuid: 'other-team',
                            organization: { uuid: 'other-org' },
                        },
                        configValue: [
                            {
                                id: '999',
                                http_url:
                                    'https://gitlab-b.example/group/repo.git',
                            },
                        ],
                    },
                    {
                        ...mockIntegrationConfig,
                        configValue: [
                            {
                                id: '999',
                                http_url: `https://${payloadHost}/group/repo.git`,
                            },
                        ],
                    },
                ],
            );

            await useCase.execute({
                payload: gitlabMergePayload,
                platformType: PlatformType.GITLAB,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    organizationAndTeamData: {
                        organizationId: 'org-uuid',
                        teamId: 'team-uuid',
                    },
                    repository: expect.objectContaining({
                        id: '999',
                        host: payloadHost,
                    }),
                }),
            );
        });

        it.each([
            [
                'the one server every config lists it on',
                ['https://bb.acme.dev/scm/a/repo.git'],
                'bb.acme.dev',
            ],
            [
                'none, when the configs list it on two servers',
                [
                    'https://bb.acme.dev/scm/a/repo.git',
                    'https://bb2.acme.dev/scm/a/repo.git',
                ],
                undefined,
            ],
        ])('carries, for a payload with no URL, %s', async (_, urls, host) => {
            // Bitbucket Data Center's payload names no URL to tell the server.
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                urls.map((http_url) => ({
                    ...mockIntegrationConfig,
                    configValue: [{ id: '999', http_url }],
                })),
            );

            await useCase.execute({
                payload: {
                    isDataCenterEvent: true,
                    pullrequest: {
                        id: 42,
                        title: 'Fix bug in auth',
                        author: { user: { id: 101, name: 'dev-user' } },
                        toRef: {
                            displayId: 'main',
                            repository: { id: 999, name: 'repo' },
                        },
                        fromRef: {
                            displayId: 'fix/auth',
                            repository: { id: 999, name: 'repo' },
                        },
                    },
                },
                platformType: PlatformType.BITBUCKET,
            });

            const [context] =
                kodyIssuesManagementServiceMock.processClosedPr.mock.calls.at(
                    -1,
                );
            expect(context.repository.host).toBe(host);
        });

        it('generates no issues when the only config lists the project id on another server', async () => {
            // Project 999 of another GitLab server: its issues would land in
            // that organization.
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [
                    {
                        ...mockIntegrationConfig,
                        configValue: [
                            {
                                id: '999',
                                name: 'group/repo',
                                http_url:
                                    'https://gitlab-b.example/group/repo.git',
                            },
                        ],
                    },
                ],
            );

            await useCase.execute({
                payload: gitlabMergePayload,
                platformType: PlatformType.GITLAB,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).not.toHaveBeenCalled();
        });

        it("generates the issues for the team the handler's context resolved", async () => {
            // The same project connected in two workspaces on one server: the
            // review ran for the second team, so its issues belong there.
            const listedHere = (team: string, org: string) => ({
                team: { uuid: team, organization: { uuid: org } },
                configValue: [
                    {
                        id: '999',
                        http_url: 'https://gitlab.example.com/org/repo.git',
                    },
                ],
            });
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [
                    listedHere('first-team', 'first-org'),
                    listedHere('team-uuid', 'org-uuid'),
                ],
            );

            await useCase.execute({
                payload: gitlabMergePayload,
                platformType: PlatformType.GITLAB,
                organizationAndTeamData: {
                    organizationId: 'org-uuid',
                    teamId: 'team-uuid',
                },
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    organizationAndTeamData: {
                        organizationId: 'org-uuid',
                        teamId: 'team-uuid',
                    },
                    repository: expect.objectContaining({
                        host: 'gitlab.example.com',
                    }),
                }),
            );
        });

        it("resolves the project's server when its mapped URL is the SSH remote", async () => {
            // The most recent config is another server's project 999.
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [
                    {
                        team: {
                            uuid: 'other-team',
                            organization: { uuid: 'other-org' },
                        },
                        configValue: [
                            {
                                id: '999',
                                http_url:
                                    'https://gitlab-b.example/group/repo.git',
                            },
                        ],
                    },
                    {
                        ...mockIntegrationConfig,
                        configValue: [
                            {
                                id: '999',
                                http_url:
                                    'https://gitlab.example.com/org/repo.git',
                            },
                        ],
                    },
                ],
            );

            await useCase.execute({
                payload: {
                    ...gitlabMergePayload,
                    project: {
                        ...gitlabMergePayload.project,
                        web_url: undefined,
                        url: 'git@gitlab.example.com:org/repo.git',
                        git_http_url: 'https://gitlab.example.com/org/repo.git',
                    },
                },
                platformType: PlatformType.GITLAB,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    organizationAndTeamData: {
                        organizationId: 'org-uuid',
                        teamId: 'team-uuid',
                    },
                    repository: expect.objectContaining({
                        host: 'gitlab.example.com',
                    }),
                }),
            );
        });

        it('should clear issues cache after processing', async () => {
            await useCase.execute({
                payload: gitlabMergePayload,
                platformType: PlatformType.GITLAB,
            });

            expect(
                kodyIssuesManagementServiceMock.clearIssuesCache,
            ).toHaveBeenCalledWith('org-uuid');
        });

        it('should lookup integration config with repository id and platform type', async () => {
            await useCase.execute({
                payload: gitlabMergePayload,
                platformType: PlatformType.GITLAB,
            });

            expect(
                integrationConfigServiceMock.findIntegrationConfigWithTeams,
            ).toHaveBeenCalledWith(
                IntegrationConfigKey.REPOSITORIES,
                '999',
                PlatformType.GITLAB,
            );
        });
    });

    describe('GitHub - successful issue generation', () => {
        beforeEach(() => {
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [mockIntegrationConfig],
            );
            pullRequestServiceMock.findByNumberAndRepositoryName.mockResolvedValue(
                { files: mockPrFiles },
            );
        });

        it('resolves the GitHub server from the web URL, not the API address', async () => {
            // A payload whose repository has no html_url: the mapped URL falls
            // back to the API address, which is no server a config lists.
            // The most recent config is a GitHub Enterprise Server's repo 888.
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [
                    {
                        team: {
                            uuid: 'other-team',
                            organization: { uuid: 'other-org' },
                        },
                        configValue: [
                            {
                                id: '888',
                                http_url: 'https://ghe-b.example/org/repo',
                            },
                        ],
                    },
                    {
                        ...mockIntegrationConfig,
                        configValue: [
                            {
                                id: '888',
                                http_url: 'https://github.com/org/repo',
                            },
                        ],
                    },
                ],
            );

            await useCase.execute({
                payload: {
                    ...githubMergePayload,
                    repository: {
                        ...githubMergePayload.repository,
                        html_url: undefined,
                        url: 'https://api.github.com/repos/org/repo',
                        clone_url: 'https://github.com/org/repo.git',
                    },
                },
                platformType: PlatformType.GITHUB,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    organizationAndTeamData: {
                        organizationId: 'org-uuid',
                        teamId: 'team-uuid',
                    },
                }),
            );
        });

        it('should call processClosedPr with correct params when GitHub PR is closed/merged', async () => {
            await useCase.execute({
                payload: githubMergePayload,
                platformType: PlatformType.GITHUB,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    organizationAndTeamData: {
                        organizationId: 'org-uuid',
                        teamId: 'team-uuid',
                    },
                    repository: expect.objectContaining({
                        id: '888',
                        name: 'repo',
                        platform: PlatformType.GITHUB,
                    }),
                    pullRequest: expect.objectContaining({
                        user: githubMergePayload.pull_request.user,
                    }),
                    prFiles: mockPrFiles,
                }),
            );
        });
    });

    describe('Forgejo - resolves the instance that sent the webhook', () => {
        // Forgejo numbers repositories per instance: repository 26 is
        // alpha/app on git.alpha.example and beta/api on git.beta.example.
        const forgejoConfig = (org: string, host: string, name: string) => ({
            team: { uuid: `team-${org}`, organization: { uuid: `org-${org}` } },
            integration: { authIntegration: { authDetails: { host } } },
            configValue: [{ id: '26', name }],
        });
        const forgejoClosedPayload = {
            action: 'closed',
            pull_request: {
                number: 7,
                title: 'Add feature Y',
                body: 'Implements feature Y',
                user: { id: 303, login: 'fj-user' },
                head: { ref: 'feat/y', sha: 'def456' },
                base: { ref: 'main' },
                html_url: 'https://git.beta.example/beta/api/pulls/7',
                merged: true,
            },
            repository: {
                id: 26,
                name: 'api',
                full_name: 'beta/api',
                default_branch: 'main',
                html_url: 'https://git.beta.example/beta/api',
            },
        };

        beforeEach(() => {
            pullRequestServiceMock.findByNumberAndRepositoryName.mockResolvedValue(
                { files: mockPrFiles },
            );
        });

        it('generates issues for the organization on the sending instance', async () => {
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [
                    forgejoConfig(
                        'alpha',
                        'https://git.alpha.example',
                        'alpha/app',
                    ),
                    forgejoConfig(
                        'beta',
                        'https://git.beta.example',
                        'beta/api',
                    ),
                ],
            );

            await useCase.execute({
                payload: forgejoClosedPayload,
                platformType: PlatformType.FORGEJO,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    organizationAndTeamData: {
                        organizationId: 'org-beta',
                        teamId: 'team-beta',
                    },
                }),
            );
        });

        it('generates nothing when only another instance has the repository id', async () => {
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [
                    forgejoConfig(
                        'alpha',
                        'https://git.alpha.example',
                        'alpha/app',
                    ),
                ],
            );

            await useCase.execute({
                payload: forgejoClosedPayload,
                platformType: PlatformType.FORGEJO,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).not.toHaveBeenCalled();
            expect(
                pullRequestServiceMock.findByNumberAndRepositoryName,
            ).not.toHaveBeenCalled();
        });
    });

    describe('early exit scenarios - should NOT call processClosedPr', () => {
        it('should skip when no integration config found (organizationAndTeamData is null)', async () => {
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [],
            );

            await useCase.execute({
                payload: gitlabMergePayload,
                platformType: PlatformType.GITLAB,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).not.toHaveBeenCalled();
        });

        it('checks a merge even if no review is stored', async () => {
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [mockIntegrationConfig],
            );
            pullRequestServiceMock.findByNumberAndRepositoryName.mockResolvedValue(
                null,
            );

            await useCase.execute({
                payload: gitlabMergePayload,
                platformType: PlatformType.GITLAB,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    pullRequest: expect.objectContaining({ merged: true }),
                    prFiles: [],
                }),
            );
        });

        it('checks a merge even if no files were saved', async () => {
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [mockIntegrationConfig],
            );
            pullRequestServiceMock.findByNumberAndRepositoryName.mockResolvedValue(
                { files: [] },
            );

            await useCase.execute({
                payload: gitlabMergePayload,
                platformType: PlatformType.GITLAB,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    pullRequest: expect.objectContaining({ merged: true }),
                    prFiles: [],
                }),
            );
        });

        it('should skip when payload has no pull request data', async () => {
            await useCase.execute({
                payload: {},
                platformType: PlatformType.GITLAB,
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).not.toHaveBeenCalled();
        });

        it('should skip for unsupported platform type', async () => {
            await useCase.execute({
                payload: gitlabMergePayload,
                platformType: 'unknown_platform',
            });

            expect(
                kodyIssuesManagementServiceMock.processClosedPr,
            ).not.toHaveBeenCalled();
        });
    });

    describe('error handling', () => {
        it('swallows a processClosedPr failure without clearing the issues cache', async () => {
            integrationConfigServiceMock.findIntegrationConfigWithTeams.mockResolvedValue(
                [mockIntegrationConfig],
            );
            pullRequestServiceMock.findByNumberAndRepositoryName.mockResolvedValue(
                { files: mockPrFiles },
            );
            kodyIssuesManagementServiceMock.processClosedPr.mockRejectedValue(
                new Error('LLM timeout'),
            );

            await expect(
                useCase.execute({
                    payload: gitlabMergePayload,
                    platformType: PlatformType.GITLAB,
                }),
            ).resolves.toBeUndefined();

            expect(
                kodyIssuesManagementServiceMock.clearIssuesCache,
            ).not.toHaveBeenCalled();
        });
    });
});
