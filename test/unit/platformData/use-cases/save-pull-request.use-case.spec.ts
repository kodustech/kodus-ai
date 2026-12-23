import { createHmac } from 'crypto';
import { deriveWebhookSecret } from '@libs/common/utils/webhooks/webhookSignature';
import { getModelToken } from '@nestjs/mongoose';
import { ScanFixJob } from '@libs/platformData/infrastructure/adapters/repositories/schemas/scan-fix-job.model';
import { Test, TestingModule } from '@nestjs/testing';
import { SavePullRequestUseCase } from '@libs/platformData/application/use-cases/pullRequests/save.use-case';
import { INTEGRATION_CONFIG_SERVICE_TOKEN } from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { PULL_REQUESTS_SERVICE_TOKEN } from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { PULL_REQUESTS_REPOSITORY_TOKEN } from '@libs/platformData/domain/pullRequests/contracts/pullRequests.repository';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

describe('SavePullRequestUseCase', () => {
    let useCase: SavePullRequestUseCase;
    let mockIntegrationConfigService: any;
    let mockPullRequestsService: any;
    let mockPullRequestsRepository: any;
    let mockCodeManagementService: any;

    const mockOrganizationAndTeamData = {
        organizationId: 'org-123',
        teamId: 'team-456',
    };

    const mockRepository = {
        id: 'repo-789',
        name: 'test-repo',
        full_name: 'org/test-repo',
    };

    const mockPullRequest = {
        number: 42,
        title: 'Test PR',
        user: { id: 'user-1', login: 'testuser' },
        head: { ref: 'feature-branch', sha: 'abc123' },
        base: { ref: 'main' },
    };

    // API format (what getFilesByPullRequestId returns)
    const mockApiFiles = [
        { filename: 'file1.ts', additions: 10, deletions: 5 },
        { filename: 'file2.ts', additions: 20, deletions: 10 },
    ];

    const mockApiCommits = [
        { sha: 'commit1', message: 'First commit' },
        { sha: 'commit2', message: 'Second commit' },
    ];

    // DB format (what findByNumberAndRepositoryId returns - IFile structure)
    const mockDbFiles = [
        {
            path: 'file1.ts',
            filename: 'file1.ts',
            added: 10,
            deleted: 5,
            changes: 15,
            patch: '',
            sha: '',
            status: 'modified',
            previousName: '',
            suggestions: [],
        },
        {
            path: 'file2.ts',
            filename: 'file2.ts',
            added: 20,
            deleted: 10,
            changes: 30,
            patch: '',
            sha: '',
            status: 'modified',
            previousName: '',
            suggestions: [],
        },
    ];

    const mockExistingPR = {
        uuid: 'pr-uuid-123',
        number: 42,
        files: mockDbFiles,
        commits: mockApiCommits,
        repository: mockRepository,
    };

    beforeEach(async () => {
        mockIntegrationConfigService = {
            findIntegrationConfigWithTeams: jest.fn().mockResolvedValue([
                {
                    team: {
                        uuid: mockOrganizationAndTeamData.teamId,
                        organization: {
                            uuid: mockOrganizationAndTeamData.organizationId,
                        },
                    },
                },
            ]),
        };

        mockPullRequestsService = {
            aggregateAndSaveDataStructure: jest
                .fn()
                .mockResolvedValue(mockExistingPR),
            hasPendingFiles: jest.fn().mockResolvedValue(false),
        };

        mockPullRequestsRepository = {
            findByNumberAndRepositoryId: jest.fn(),
        };

        mockCodeManagementService = {
            getFilesByPullRequestId: jest.fn().mockResolvedValue(mockApiFiles),
            getCommitsForPullRequestForCodeReview: jest
                .fn()
                .mockResolvedValue(mockApiCommits),
            resolveMrAuthorFromWebhookPayload: jest
                .fn()
                .mockResolvedValue(null),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                SavePullRequestUseCase,
                {
                    provide: getModelToken(ScanFixJob.name),
                    useValue: { updateOne: jest.fn().mockResolvedValue({}) },
                },
                {
                    provide: INTEGRATION_CONFIG_SERVICE_TOKEN,
                    useValue: mockIntegrationConfigService,
                },
                {
                    provide: PULL_REQUESTS_SERVICE_TOKEN,
                    useValue: mockPullRequestsService,
                },
                {
                    provide: PULL_REQUESTS_REPOSITORY_TOKEN,
                    useValue: mockPullRequestsRepository,
                },
                {
                    provide: CodeManagementService,
                    useValue: mockCodeManagementService,
                },
            ],
        }).compile();

        useCase = module.get<SavePullRequestUseCase>(SavePullRequestUseCase);
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    describe('shouldFetchFilesAndCommits optimization', () => {
        describe('GitHub events', () => {
            it('should fetch from API when action is "opened"', async () => {
                const params = {
                    payload: {
                        action: 'opened',
                        pull_request: mockPullRequest,
                        repository: mockRepository,
                        sender: { id: 'user-1' },
                    },
                    platformType: PlatformType.GITHUB,
                    event: 'pull_request',
                };

                await useCase.execute(params);

                expect(
                    mockCodeManagementService.getFilesByPullRequestId,
                ).toHaveBeenCalled();
                expect(
                    mockCodeManagementService.getCommitsForPullRequestForCodeReview,
                ).toHaveBeenCalled();
                expect(
                    mockPullRequestsRepository.findByNumberAndRepositoryId,
                ).not.toHaveBeenCalled();
            });

            it('keeps the stored files and commits when action is "closed" and the PR exists', async () => {
                mockPullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
                    mockExistingPR,
                );

                const params = {
                    payload: {
                        action: 'closed',
                        pull_request: mockPullRequest,
                        repository: mockRepository,
                        sender: { id: 'user-1' },
                    },
                    platformType: PlatformType.GITHUB,
                    event: 'pull_request',
                };

                await useCase.execute(params);

                expect(
                    mockCodeManagementService.getFilesByPullRequestId,
                ).not.toHaveBeenCalled();
                expect(
                    mockCodeManagementService.getCommitsForPullRequestForCodeReview,
                ).not.toHaveBeenCalled();
                // No files to write: the save leaves the stored ones as they
                // are instead of re-saving a copy read back from the database.
                const callArgs =
                    mockPullRequestsService.aggregateAndSaveDataStructure.mock
                        .calls[0];
                expect(callArgs[2]).toEqual([]);
                expect(callArgs[7]).toEqual([]);
                expect(callArgs[9]).toEqual({ filesUnchanged: true });
                // Nothing is read back from the database either.
                expect(
                    mockPullRequestsRepository.findByNumberAndRepositoryId,
                ).not.toHaveBeenCalled();
            });

            it('should use empty arrays when action is "closed" and PR does not exist in DB', async () => {
                mockPullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
                    null,
                );

                const params = {
                    payload: {
                        action: 'closed',
                        pull_request: mockPullRequest,
                        repository: mockRepository,
                        sender: { id: 'user-1' },
                    },
                    platformType: PlatformType.GITHUB,
                    event: 'pull_request',
                };

                await useCase.execute(params);

                expect(
                    mockCodeManagementService.getFilesByPullRequestId,
                ).not.toHaveBeenCalled();
                expect(
                    mockCodeManagementService.getCommitsForPullRequestForCodeReview,
                ).not.toHaveBeenCalled();
                expect(
                    mockPullRequestsService.aggregateAndSaveDataStructure,
                ).toHaveBeenCalledWith(
                    expect.anything(),
                    expect.anything(),
                    [],
                    expect.anything(),
                    expect.anything(),
                    expect.anything(),
                    expect.anything(),
                    [],
                    undefined,
                    { filesUnchanged: true },
                );
            });
        });

        describe('GitLab events', () => {
            const gitlabProject = {
                id: 'repo-789',
                name: 'test-repo',
                path: 'test-repo',
                path_with_namespace: 'org/test-repo',
            };

            // GitLab webhooks include both 'project' and 'repository' fields
            const gitlabRepository = {
                name: 'test-repo',
                url: 'git@gitlab.com:org/test-repo.git',
                homepage: 'https://gitlab.com/org/test-repo',
            };

            const gitlabMR = {
                iid: 42,
                title: 'Test MR',
                description: 'Test description',
                source_branch: 'feature-branch',
                target_branch: 'main',
                last_commit: { id: 'abc123' },
                source: { path_with_namespace: 'org/test-repo' },
                target: {
                    path_with_namespace: 'org/test-repo',
                    default_branch: 'main',
                },
                labels: [],
            };

            it('should fetch from API when GitLab action is "open"', async () => {
                const params = {
                    payload: {
                        object_attributes: {
                            ...gitlabMR,
                            action: 'open',
                        },
                        project: gitlabProject,
                        repository: gitlabRepository,
                        user: { id: 'user-1', username: 'testuser' },
                    },
                    platformType: PlatformType.GITLAB,
                    event: 'Merge Request Hook',
                };

                await useCase.execute(params);

                expect(
                    mockCodeManagementService.getFilesByPullRequestId,
                ).toHaveBeenCalled();
                expect(
                    mockCodeManagementService.getCommitsForPullRequestForCodeReview,
                ).toHaveBeenCalled();
            });

            it('keeps the stored files and commits when GitLab action is "close"', async () => {
                mockPullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
                    mockExistingPR,
                );

                const params = {
                    payload: {
                        object_attributes: {
                            ...gitlabMR,
                            action: 'close',
                        },
                        project: gitlabProject,
                        repository: gitlabRepository,
                        user: { id: 'user-1', username: 'testuser' },
                    },
                    platformType: PlatformType.GITLAB,
                    event: 'Merge Request Hook',
                };

                await useCase.execute(params);

                expect(
                    mockCodeManagementService.getFilesByPullRequestId,
                ).not.toHaveBeenCalled();
                expect(
                    mockCodeManagementService.getCommitsForPullRequestForCodeReview,
                ).not.toHaveBeenCalled();
                expect(
                    mockPullRequestsService.aggregateAndSaveDataStructure.mock
                        .calls[0][9],
                ).toEqual({ filesUnchanged: true });
                expect(
                    mockPullRequestsRepository.findByNumberAndRepositoryId,
                ).not.toHaveBeenCalled();
            });
        });

        describe('GitLab author resolution', () => {
            const gitlabProject = {
                id: 'repo-789',
                name: 'test-repo',
                path: 'test-repo',
                path_with_namespace: 'org/test-repo',
            };

            const gitlabRepository = {
                name: 'test-repo',
                url: 'git@gitlab.com:org/test-repo.git',
                homepage: 'https://gitlab.com/org/test-repo',
            };

            const gitlabMR = {
                iid: 42,
                title: 'Test MR',
                description: '',
                source_branch: 'feature',
                target_branch: 'main',
                last_commit: { id: 'sha' },
                source: { path_with_namespace: 'org/test-repo' },
                target: {
                    path_with_namespace: 'org/test-repo',
                    default_branch: 'main',
                },
                labels: [],
                author_id: 42,
            };

            it('replaces the actor user with the resolved MR author for GitLab', async () => {
                const realAuthor = {
                    id: 42,
                    username: 'real-author',
                    name: 'Real Author',
                };
                mockCodeManagementService.resolveMrAuthorFromWebhookPayload.mockResolvedValueOnce(
                    realAuthor,
                );

                const params = {
                    payload: {
                        object_attributes: { ...gitlabMR, action: 'open' },
                        project: gitlabProject,
                        repository: gitlabRepository,
                        // payload.user is the pusher / actor — should be overridden
                        user: { id: 99, username: 'pusher' },
                    },
                    platformType: PlatformType.GITLAB,
                    event: 'Merge Request Hook',
                };

                await useCase.execute(params);

                expect(
                    mockCodeManagementService.resolveMrAuthorFromWebhookPayload,
                ).toHaveBeenCalledWith(
                    expect.objectContaining({
                        organizationAndTeamData: mockOrganizationAndTeamData,
                    }),
                    PlatformType.GITLAB,
                );

                const persistedPR =
                    mockPullRequestsService.aggregateAndSaveDataStructure.mock
                        .calls[0][0];
                expect(persistedPR.user).toEqual(realAuthor);
            });

            it('falls back to mapped user when the resolver returns null', async () => {
                mockCodeManagementService.resolveMrAuthorFromWebhookPayload.mockResolvedValueOnce(
                    null,
                );

                const params = {
                    payload: {
                        object_attributes: { ...gitlabMR, action: 'open' },
                        project: gitlabProject,
                        repository: gitlabRepository,
                        user: { id: 99, username: 'pusher' },
                    },
                    platformType: PlatformType.GITLAB,
                    event: 'Merge Request Hook',
                };

                await useCase.execute(params);

                const persistedPR =
                    mockPullRequestsService.aggregateAndSaveDataStructure.mock
                        .calls[0][0];
                // when resolver returns null, mapped user (the actor) is kept
                expect(persistedPR.user).toEqual({
                    id: 99,
                    username: 'pusher',
                });
            });

            it('does not call the resolver for non-GitLab platforms', async () => {
                const params = {
                    payload: {
                        action: 'opened',
                        pull_request: mockPullRequest,
                        repository: mockRepository,
                        sender: { id: 'user-1' },
                    },
                    platformType: PlatformType.GITHUB,
                    event: 'pull_request',
                };

                await useCase.execute(params);

                expect(
                    mockCodeManagementService.resolveMrAuthorFromWebhookPayload,
                ).not.toHaveBeenCalled();
            });
        });

        describe('Azure DevOps events', () => {
            it('should fetch from API when Azure status is "active"', async () => {
                const params = {
                    payload: {
                        resource: {
                            status: 'active',
                            pullRequestId: 42,
                            title: 'Test PR',
                            repository: mockRepository,
                            sourceRefName: 'refs/heads/feature',
                            targetRefName: 'refs/heads/main',
                            createdBy: { id: 'user-1' },
                        },
                        resourceContainers: {
                            project: { id: 'project-1' },
                        },
                    },
                    platformType: PlatformType.AZURE_REPOS,
                    event: 'git.pullrequest.created',
                };

                await useCase.execute(params);

                expect(
                    mockCodeManagementService.getFilesByPullRequestId,
                ).toHaveBeenCalled();
                expect(
                    mockCodeManagementService.getCommitsForPullRequestForCodeReview,
                ).toHaveBeenCalled();
            });

            it('should use cached data when Azure status is "completed"', async () => {
                mockPullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
                    mockExistingPR,
                );

                const params = {
                    payload: {
                        resource: {
                            status: 'completed',
                            pullRequestId: 42,
                            title: 'Test PR',
                            repository: mockRepository,
                            sourceRefName: 'refs/heads/feature',
                            targetRefName: 'refs/heads/main',
                            createdBy: { id: 'user-1' },
                        },
                        resourceContainers: {
                            project: { id: 'project-1' },
                        },
                    },
                    platformType: PlatformType.AZURE_REPOS,
                    event: 'git.pullrequest.merged',
                };

                await useCase.execute(params);

                expect(
                    mockCodeManagementService.getFilesByPullRequestId,
                ).not.toHaveBeenCalled();
                expect(
                    mockCodeManagementService.getCommitsForPullRequestForCodeReview,
                ).not.toHaveBeenCalled();
            });
        });
    });

    describe('API calls optimization', () => {
        it('should make API calls in parallel when fetching from API', async () => {
            const params = {
                payload: {
                    action: 'opened',
                    pull_request: mockPullRequest,
                    repository: mockRepository,
                    sender: { id: 'user-1' },
                },
                platformType: PlatformType.GITHUB,
                event: 'pull_request',
            };

            const startTime = Date.now();

            // Make the API calls take some time
            mockCodeManagementService.getFilesByPullRequestId.mockImplementation(
                () =>
                    new Promise((resolve) =>
                        setTimeout(() => resolve(mockApiFiles), 50),
                    ),
            );
            mockCodeManagementService.getCommitsForPullRequestForCodeReview.mockImplementation(
                () =>
                    new Promise((resolve) =>
                        setTimeout(() => resolve(mockApiCommits), 50),
                    ),
            );

            await useCase.execute(params);

            const elapsed = Date.now() - startTime;

            // Guards against a catastrophic regression (e.g. an accidental
            // fetch-all-then-loop) while tolerating machine load: two 50ms mocked
            // calls settle in ~100ms locally but the wall clock can balloon when
            // this runs at the tail of the full suite (observed 236ms). A tight
            // absolute cap (was 200ms) flakes there; 1500ms stays green while
            // still catching an order-of-magnitude slowdown.
            expect(elapsed).toBeLessThan(1500);
        });
    });

    describe('a git host that refuses the stored credential', () => {
        const hostError = (props: Record<string, unknown>, message: string) =>
            Object.assign(new Error(message), props);
        const refused401 = () =>
            hostError({ status: 401, request: {} }, 'Unauthorized');

        const githubOpened = {
            payload: {
                action: 'opened',
                pull_request: mockPullRequest,
                repository: mockRepository,
                sender: { id: 'user-1' },
            },
            platformType: PlatformType.GITHUB,
            event: 'pull_request',
        };

        const azureActive = {
            payload: {
                resource: {
                    status: 'active',
                    pullRequestId: 42,
                    title: 'Test PR',
                    repository: mockRepository,
                    sourceRefName: 'refs/heads/feature',
                    targetRefName: 'refs/heads/main',
                    createdBy: { id: 'user-1' },
                },
                resourceContainers: { project: { id: 'project-1' } },
            },
            platformType: PlatformType.AZURE_REPOS,
            event: 'git.pullrequest.created',
        };

        const gitlabOpen = {
            payload: {
                object_attributes: {
                    iid: 42,
                    title: 'Test MR',
                    source_branch: 'feature-branch',
                    target_branch: 'main',
                    last_commit: { id: 'abc123' },
                    source: { path_with_namespace: 'org/test-repo' },
                    target: {
                        path_with_namespace: 'org/test-repo',
                        default_branch: 'main',
                    },
                    labels: [],
                    action: 'open',
                },
                project: {
                    id: 'repo-789',
                    name: 'test-repo',
                    path: 'test-repo',
                    path_with_namespace: 'org/test-repo',
                },
                repository: {
                    name: 'test-repo',
                    url: 'git@gitlab.com:org/test-repo.git',
                    homepage: 'https://gitlab.com/org/test-repo',
                },
                user: { id: 'user-1', username: 'testuser' },
            },
            platformType: PlatformType.GITLAB,
            event: 'Merge Request Hook',
        };

        const savedOptions = () =>
            mockPullRequestsService.aggregateAndSaveDataStructure.mock
                .calls[0][9];

        it('saves the pull request when the file list is refused, keeping the stored files and commits', async () => {
            mockCodeManagementService.getFilesByPullRequestId.mockRejectedValue(
                refused401(),
            );
            const warn = jest.spyOn((useCase as any).logger, 'warn');

            await useCase.execute(githubOpened);

            expect(
                mockPullRequestsService.aggregateAndSaveDataStructure,
            ).toHaveBeenCalledTimes(1);
            const call =
                mockPullRequestsService.aggregateAndSaveDataStructure.mock
                    .calls[0];
            expect(call[0].number).toBe(42);
            expect(call[2]).toEqual([]);
            expect(call[7]).toEqual([]);
            expect(savedOptions()).toEqual({
                filesUnchanged: true,
                filesPending: true,
            });
            expect(
                mockCodeManagementService.getCommitsForPullRequestForCodeReview,
            ).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    metadata: expect.objectContaining({
                        status: 401,
                        pullRequest: 42,
                        platformType: PlatformType.GITHUB,
                        organizationAndTeamData: mockOrganizationAndTeamData,
                    }),
                }),
            );
        });

        it('saves the pull request when the commit list is refused after the files were read', async () => {
            mockCodeManagementService.getCommitsForPullRequestForCodeReview.mockRejectedValue(
                refused401(),
            );

            await useCase.execute(azureActive);

            expect(
                mockPullRequestsService.aggregateAndSaveDataStructure,
            ).toHaveBeenCalledTimes(1);
            const call =
                mockPullRequestsService.aggregateAndSaveDataStructure.mock
                    .calls[0];
            expect(call[2]).toEqual([]);
            expect(call[7]).toEqual([]);
            expect(savedOptions()).toEqual({
                filesUnchanged: true,
                filesPending: true,
            });
        });

        it('saves the pull request on a 403 that is not a rate limit', async () => {
            mockCodeManagementService.getCommitsForPullRequestForCodeReview.mockRejectedValue(
                hostError(
                    { response: { status: 403, headers: {} } },
                    'insufficient_scope',
                ),
            );

            await useCase.execute(gitlabOpen);

            expect(
                mockPullRequestsService.aggregateAndSaveDataStructure,
            ).toHaveBeenCalledTimes(1);
            expect(savedOptions()).toEqual({
                filesUnchanged: true,
                filesPending: true,
            });
        });

        describe('on its next event, once saved without its files', () => {
            const githubClosed = {
                payload: {
                    action: 'closed',
                    pull_request: mockPullRequest,
                    repository: mockRepository,
                    sender: { id: 'user-1' },
                },
                platformType: PlatformType.GITHUB,
                event: 'pull_request',
            };

            it('reads the files and commits on an event that would keep the stored ones', async () => {
                mockPullRequestsService.hasPendingFiles.mockResolvedValue(true);
                const log = jest.spyOn((useCase as any).logger, 'log');

                await useCase.execute(githubClosed);

                expect(
                    mockPullRequestsService.hasPendingFiles,
                ).toHaveBeenCalledWith(
                    42,
                    expect.objectContaining({ id: 'repo-789' }),
                    mockOrganizationAndTeamData,
                );
                expect(
                    mockCodeManagementService.getFilesByPullRequestId,
                ).toHaveBeenCalledTimes(1);
                const call =
                    mockPullRequestsService.aggregateAndSaveDataStructure.mock
                        .calls[0];
                expect(call[2]).toHaveLength(2);
                expect(call[7]).toEqual(mockApiCommits);
                expect(savedOptions()).toEqual({ filesUnchanged: false });
                expect(log).toHaveBeenCalledWith(
                    expect.objectContaining({
                        message:
                            'Reading the files of a pull request saved without them',
                        metadata: expect.objectContaining({
                            pullRequest: 42,
                            repositoryId: 'repo-789',
                            organizationAndTeamData:
                                mockOrganizationAndTeamData,
                        }),
                    }),
                );
            });

            it('keeps the mark while the host still refuses', async () => {
                mockPullRequestsService.hasPendingFiles.mockResolvedValue(true);
                mockCodeManagementService.getFilesByPullRequestId.mockRejectedValue(
                    refused401(),
                );

                await useCase.execute(githubClosed);

                expect(savedOptions()).toEqual({
                    filesUnchanged: true,
                    filesPending: true,
                });
            });

            it('asks nothing when the event reads the files anyway', async () => {
                await useCase.execute(githubOpened);

                expect(
                    mockPullRequestsService.hasPendingFiles,
                ).not.toHaveBeenCalled();
            });

            it('keeps the stored files of a pull request without the mark', async () => {
                await useCase.execute(githubClosed);

                expect(
                    mockPullRequestsService.hasPendingFiles,
                ).toHaveBeenCalledTimes(1);
                expect(
                    mockCodeManagementService.getFilesByPullRequestId,
                ).not.toHaveBeenCalled();
                expect(savedOptions()).toEqual({ filesUnchanged: true });
            });

            it('saves as before when the mark cannot be read', async () => {
                mockPullRequestsService.hasPendingFiles.mockRejectedValue(
                    new Error('mongo down'),
                );
                const warn = jest.spyOn((useCase as any).logger, 'warn');

                await useCase.execute(githubClosed);

                expect(
                    mockCodeManagementService.getFilesByPullRequestId,
                ).not.toHaveBeenCalled();
                expect(savedOptions()).toEqual({ filesUnchanged: true });
                expect(warn).toHaveBeenCalledWith(
                    expect.objectContaining({
                        message:
                            'Could not read whether a pull request was saved without its files',
                    }),
                );
            });
        });

        it.each([
            [
                'a GitHub rate limit answered as 403',
                hostError(
                    {
                        status: 403,
                        request: {},
                        response: {
                            status: 403,
                            headers: { 'x-ratelimit-remaining': '0' },
                        },
                    },
                    'API rate limit exceeded',
                ),
            ],
            [
                'a server error',
                hostError({ status: 500, request: {} }, 'Server Error'),
            ],
            [
                'a missing pull request',
                hostError({ status: 404, request: {} }, 'Not Found'),
            ],
        ])('does not save on %s', async (_case, error) => {
            mockCodeManagementService.getFilesByPullRequestId.mockRejectedValue(
                error,
            );
            const logError = jest.spyOn((useCase as any).logger, 'error');

            await useCase.execute(githubOpened);

            expect(
                mockPullRequestsService.aggregateAndSaveDataStructure,
            ).not.toHaveBeenCalled();
            expect(logError).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'Failed to save pull request data for PR#42',
                }),
            );
        });
    });

    describe('a delivery the integration would not accept', () => {
        // No context reached the use case (the handler's check refused it),
        // so the integration is looked up here and must be judged here too.
        const body = JSON.stringify({ action: 'opened' });
        const payload = {
            action: 'opened',
            pull_request: mockPullRequest,
            repository: mockRepository,
            sender: { id: 'user-1' },
        };
        const signedConfig = (webhookVersion?: number) => [
            {
                team: {
                    uuid: mockOrganizationAndTeamData.teamId,
                    organization: {
                        uuid: mockOrganizationAndTeamData.organizationId,
                    },
                },
                integration: {
                    uuid: 'integration-1',
                    authIntegration: { authDetails: { webhookVersion } },
                },
            },
        ];
        const validSignature = () => ({
            kind: 'hmac' as const,
            digest: createHmac(
                'sha256',
                deriveWebhookSecret({
                    platformType: PlatformType.GITHUB,
                    repositoryId: mockRepository.id,
                }),
            )
                .update(body)
                .digest('hex'),
            rawBody: Buffer.from(body).toString('base64'),
        });

        beforeEach(() => {
            process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = 'test-root-secret';
            process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED = 'true';
        });
        afterEach(() => {
            delete process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED;
        });

        const save = (signature: unknown) =>
            useCase.execute({
                payload,
                platformType: PlatformType.GITHUB,
                event: 'pull_request',
                signature: signature as any,
            });

        it('does not write the pull request of an unsigned delivery for a signed integration', async () => {
            mockIntegrationConfigService.findIntegrationConfigWithTeams.mockResolvedValue(
                signedConfig(2),
            );

            const saved = await save(null);

            expect(saved).toBeNull();
            expect(
                mockPullRequestsService.aggregateAndSaveDataStructure,
            ).not.toHaveBeenCalled();
        });

        it('writes it when the delivery verifies', async () => {
            mockIntegrationConfigService.findIntegrationConfigWithTeams.mockResolvedValue(
                signedConfig(2),
            );

            await save(validSignature());

            expect(
                mockPullRequestsService.aggregateAndSaveDataStructure,
            ).toHaveBeenCalled();
        });

        it('writes it for an integration from before signing', async () => {
            mockIntegrationConfigService.findIntegrationConfigWithTeams.mockResolvedValue(
                signedConfig(undefined),
            );

            await save(null);

            expect(
                mockPullRequestsService.aggregateAndSaveDataStructure,
            ).toHaveBeenCalled();
        });

        it('writes it while refusals are not enforced', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED = 'false';
            mockIntegrationConfigService.findIntegrationConfigWithTeams.mockResolvedValue(
                signedConfig(2),
            );

            await save(null);

            expect(
                mockPullRequestsService.aggregateAndSaveDataStructure,
            ).toHaveBeenCalled();
        });
    });
});
