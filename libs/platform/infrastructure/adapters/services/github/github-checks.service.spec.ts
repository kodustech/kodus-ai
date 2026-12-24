import {
    CheckConclusion,
    CheckStatus,
    UnknownCheckConclusionError,
} from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';
import { isRateLimitError } from '@libs/core/workflow/domain/errors/rate-limit.error';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import { Test, TestingModule } from '@nestjs/testing';
import { GithubChecksService } from './github-checks.service';
import { GithubService } from './github.service';

describe('GithubChecksService', () => {
    let service: GithubChecksService;
    let mockGithubService: jest.Mocked<GithubService>;
    let mockOctokit: any;

    const mockOrganizationAndTeamData = {
        organizationId: 'org-1',
        installationId: 12345,
    } as any;

    const mockRepository = {
        owner: 'kodus-ai',
        name: 'kodus',
    } as any;

    beforeEach(async () => {
        mockOctokit = {
            checks: {
                create: jest.fn(),
                update: jest.fn(),
                listForRef: jest.fn(),
                get: jest.fn(),
            },
            repos: {
                createCommitStatus: jest.fn().mockResolvedValue({ data: { id: 1 } }),
            },
            graphql: jest.fn(),
        };

        mockGithubService = {
            getGithubAuthDetails: jest
                .fn()
                .mockResolvedValue({ authMode: AuthMode.OAUTH }),
            getAuthenticatedOctokit: jest.fn().mockResolvedValue(mockOctokit),
            getGithubAppId: jest.fn().mockReturnValue(4242),
        } as any;

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                GithubChecksService,
                {
                    provide: GithubService,
                    useValue: mockGithubService,
                },
            ],
        }).compile();

        service = module.get<GithubChecksService>(GithubChecksService);
    });

    describe('findCheckRun', () => {
        const findParams = {
            organizationAndTeamData: mockOrganizationAndTeamData,
            repository: mockRepository,
            headSha: 'sha123',
            name: 'Kody Code Review',
        };

        it('should return the id of an in-progress check run (reusable)', async () => {
            mockOctokit.checks.listForRef.mockResolvedValue({
                data: {
                    check_runs: [{ id: 100, status: 'in_progress' }],
                },
            });

            const result = await service.findCheckRun(findParams);

            expect(mockOctokit.checks.listForRef).toHaveBeenCalledWith({
                owner: 'kodus-ai',
                repo: 'kodus',
                ref: 'sha123',
                check_name: 'Kody Code Review',
                filter: 'latest',
                per_page: 1,
            });
            expect(result).toBe(100);
        });

        it('should return null for a completed check run (cannot be reopened)', async () => {
            mockOctokit.checks.listForRef.mockResolvedValue({
                data: {
                    check_runs: [
                        { id: 100, status: 'completed', conclusion: 'failure' },
                    ],
                },
            });

            const result = await service.findCheckRun(findParams);

            expect(result).toBeNull();
        });

        it('should return null when no check run exists', async () => {
            mockOctokit.checks.listForRef.mockResolvedValue({
                data: { check_runs: [] },
            });

            const result = await service.findCheckRun(findParams);

            expect(result).toBeNull();
        });

        it('should return null on error', async () => {
            mockOctokit.checks.listForRef.mockRejectedValue(
                new Error('Failed'),
            );

            const result = await service.findCheckRun(findParams);

            expect(result).toBeNull();
        });
    });

    describe('isCheckRunOpen', () => {
        const params = {
            organizationAndTeamData: mockOrganizationAndTeamData,
            repository: mockRepository,
            checkRunId: '100',
        };

        it.each([
            ['queued', true],
            ['in_progress', true],
            ['completed', false],
        ])('reads a %s check run as open: %s', async (status, open) => {
            mockOctokit.checks.get.mockResolvedValue({
                data: { id: 100, status },
            });

            await expect(service.isCheckRunOpen(params)).resolves.toBe(open);
            expect(mockOctokit.checks.get).toHaveBeenCalledWith({
                owner: 'kodus-ai',
                repo: 'kodus',
                check_run_id: 100,
            });
        });

        it('cannot tell under PAT auth, which has no Checks API', async () => {
            mockGithubService.getGithubAuthDetails.mockResolvedValue({
                authMode: AuthMode.TOKEN,
            } as any);

            await expect(service.isCheckRunOpen(params)).resolves.toBeNull();
            expect(mockOctokit.checks.get).not.toHaveBeenCalled();
        });

        it('cannot tell when GitHub does not answer, rather than calling the check closed', async () => {
            mockOctokit.checks.get.mockRejectedValue(new Error('502'));

            await expect(service.isCheckRunOpen(params)).resolves.toBeNull();
        });
    });

    describe('createCheckRun annotations', () => {
        it('sends the first annotations with the create, in the wire shape', async () => {
            mockOctokit.checks.create.mockResolvedValue({ data: { id: 7 } });
            await service.createCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                headSha: 'sha',
                status: CheckStatus.IN_PROGRESS,
                name: 'Kody Proof e2e',
                output: { title: 't', summary: 's', annotations: [{ path: 'a.ts', startLine: 3, endLine: 3, level: 'failure', message: 'm' }] },
            });
            expect(mockOctokit.checks.create.mock.calls[0][0].output.annotations).toEqual([{ path: 'a.ts', start_line: 3, end_line: 3, annotation_level: 'failure', message: 'm' }]);
        });
    });

    describe('createCheckRun', () => {
        it('should create a check run with status IN_PROGRESS', async () => {
            const mockResponse = { data: { id: 100 } };
            mockOctokit.checks.create.mockResolvedValue(mockResponse);

            const result = await service.createCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                headSha: 'sha123',
                name: 'test-check',
                status: CheckStatus.IN_PROGRESS,
                output: { title: 'Test', summary: 'Summary' },
            });

            expect(
                mockGithubService.getAuthenticatedOctokit,
            ).toHaveBeenCalledWith(mockOrganizationAndTeamData);
            expect(mockOctokit.checks.create).toHaveBeenCalledWith({
                owner: 'kodus-ai',
                repo: 'kodus',
                name: 'test-check',
                head_sha: 'sha123',
                status: 'in_progress',
                started_at: expect.any(String),
                output: { title: 'Test', summary: 'Summary' },
            });
            expect(result).toBe(100);
        });

        it('should return null on error', async () => {
            mockOctokit.checks.create.mockRejectedValue(new Error('Failed'));

            const result = await service.createCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                headSha: 'sha123',
                name: 'test-check',
                status: CheckStatus.IN_PROGRESS,
            } as any);

            expect(result).toBeNull();
        });

        // The installation lacks `checks:write` until the customer accepts the
        // new app permissions — a customer-side state, logged as error on
        // every PR (235/day).
        it('logs a missing checks permission as warn, not error', async () => {
            mockOctokit.checks.create.mockRejectedValue(
                Object.assign(
                    new Error('Resource not accessible by integration'),
                    { status: 403 },
                ),
            );
            const logger = (service as any).logger;
            logger.error = jest.fn();
            logger.warn = jest.fn();

            const result = await service.createCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                headSha: 'sha123',
                name: 'test-check',
                status: CheckStatus.IN_PROGRESS,
            } as any);

            expect(result).toBeNull();
            expect(logger.error).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    metadata: expect.objectContaining({
                        organizationId: 'org-1',
                    }),
                }),
            );
        });
    });

    describe('updateCheckRun', () => {
        it('should update a check run with status COMPLETED and conclusion SUCCESS', async () => {
            mockOctokit.checks.update.mockResolvedValue({});

            const result = await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 100,
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.SUCCESS,
            });

            expect(mockOctokit.checks.update).toHaveBeenCalledWith({
                owner: 'kodus-ai',
                repo: 'kodus',
                check_run_id: 100,
                status: 'completed',
                conclusion: 'success',
            });
            expect(result).toBe(true);
        });

        it('sends the annotations of the output in the wire shape GitHub takes, a warning or a failure on a line', async () => {
            mockOctokit.checks.update.mockResolvedValue({});

            await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 100,
                status: CheckStatus.IN_PROGRESS,
                output: {
                    title: 't',
                    summary: 's',
                    annotations: [
                        { path: 'cypress/e2e/a.cy.ts', startLine: 12, endLine: 12, level: 'failure', title: 'works', message: 'expected 3' },
                        { path: 'cypress/e2e/b.cy.ts', startLine: 1, endLine: 1, level: 'warning', message: 'timeout' },
                    ],
                },
            });

            expect(mockOctokit.checks.update.mock.calls[0][0].output).toEqual({
                title: 't',
                summary: 's',
                annotations: [
                    { path: 'cypress/e2e/a.cy.ts', start_line: 12, end_line: 12, annotation_level: 'failure', title: 'works', message: 'expected 3' },
                    { path: 'cypress/e2e/b.cy.ts', start_line: 1, end_line: 1, annotation_level: 'warning', message: 'timeout' },
                ],
            });
        });

        it('sends an output with no annotations exactly as before', async () => {
            mockOctokit.checks.update.mockResolvedValue({});
            await service.updateCheckRun({ organizationAndTeamData: mockOrganizationAndTeamData, repository: mockRepository, checkRunId: 100, output: { title: 't', summary: 's' } });
            expect(mockOctokit.checks.update.mock.calls[0][0].output).toEqual({ title: 't', summary: 's' });
        });

        it('should handle string checkRunId', async () => {
            mockOctokit.checks.update.mockResolvedValue({});

            await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: '100',
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.SUCCESS,
            });

            expect(mockOctokit.checks.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    check_run_id: 100,
                }),
            );
        });

        it('should return false on error', async () => {
            mockOctokit.checks.update.mockRejectedValue(new Error('Failed'));

            const result = await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 100,
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.FAILURE,
            });

            expect(result).toBe(false);
        });

        it.each([
            [CheckConclusion.ACTION_REQUIRED, 'action_required'],
            [CheckConclusion.CANCELLED, 'cancelled'],
            [CheckConclusion.TIMED_OUT, 'timed_out'],
            [CheckConclusion.FAILURE, 'failure'],
            [CheckConclusion.NEUTRAL, 'neutral'],
            [CheckConclusion.SKIPPED, 'skipped'],
        ])('maps %s to the GitHub conclusion %s', async (conclusion, wire) => {
            mockOctokit.checks.update.mockResolvedValue({});

            await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 100,
                status: CheckStatus.COMPLETED,
                conclusion,
            });

            expect(mockOctokit.checks.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    status: 'completed',
                    conclusion: wire,
                }),
            );
        });

        it('maps QUEUED to the GitHub status queued', async () => {
            mockOctokit.checks.update.mockResolvedValue({});

            await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 100,
                status: CheckStatus.QUEUED,
            });

            const call = mockOctokit.checks.update.mock.calls[0][0];
            expect(call.status).toBe('queued');
            expect(call).not.toHaveProperty('conclusion');
        });

        it('throws on an unknown conclusion instead of reporting success', async () => {
            await expect(
                service.updateCheckRun({
                    organizationAndTeamData: mockOrganizationAndTeamData,
                    repository: mockRepository,
                    checkRunId: 100,
                    status: CheckStatus.COMPLETED,
                    conclusion: 'stale' as CheckConclusion,
                }),
            ).rejects.toBeInstanceOf(UnknownCheckConclusionError);
            expect(mockOctokit.checks.update).not.toHaveBeenCalled();
        });

        it('throws when a completed check has no conclusion', async () => {
            await expect(
                service.updateCheckRun({
                    organizationAndTeamData: mockOrganizationAndTeamData,
                    repository: mockRepository,
                    checkRunId: 100,
                    status: CheckStatus.COMPLETED,
                }),
            ).rejects.toBeInstanceOf(UnknownCheckConclusionError);
            expect(mockOctokit.checks.update).not.toHaveBeenCalled();
        });

        it('throws on a prototype key used as conclusion', async () => {
            await expect(
                service.updateCheckRun({
                    organizationAndTeamData: mockOrganizationAndTeamData,
                    repository: mockRepository,
                    checkRunId: 100,
                    conclusion: 'toString' as CheckConclusion,
                }),
            ).rejects.toBeInstanceOf(UnknownCheckConclusionError);
        });
    });
    describe('findLatestCompletedCheckRun', () => {
        const params = {
            organizationAndTeamData: mockOrganizationAndTeamData,
            repository: mockRepository,
            headSha: 'head-sha',
            name: 'Kody Code Review',
        };

        it('returns the most recently completed run, ignoring order and runs still in progress', async () => {
            mockOctokit.checks.listForRef.mockResolvedValue({
                data: {
                    check_runs: [
                        {
                            id: 1,
                            status: 'completed',
                            conclusion: 'failure',
                            completed_at: '2026-11-05T10:00:00Z',
                            html_url: 'https://github.com/run/1',
                            output: {
                                title: 'Code Review Failed',
                                summary: 'x',
                            },
                        },
                        {
                            id: 3,
                            status: 'in_progress',
                            conclusion: null,
                            completed_at: null,
                        },
                        {
                            id: 2,
                            status: 'completed',
                            conclusion: 'success',
                            completed_at: '2026-11-05T11:00:00Z',
                            html_url: 'https://github.com/run/2',
                            output: {
                                title: 'Code Review Complete',
                                summary: 'y',
                            },
                        },
                    ],
                },
            });

            const result = await service.findLatestCompletedCheckRun(params);

            expect(mockOctokit.checks.listForRef).toHaveBeenCalledWith({
                owner: 'kodus-ai',
                repo: 'kodus',
                ref: 'head-sha',
                check_name: 'Kody Code Review',
                status: 'completed',
                filter: 'all',
                app_id: 4242,
                per_page: 100,
            });
            expect(result).toEqual({
                id: 2,
                conclusion: 'success',
                title: 'Code Review Complete',
                htmlUrl: 'https://github.com/run/2',
            });
        });

        it('ignores a stale run, which cannot be posted again', async () => {
            mockOctokit.checks.listForRef.mockResolvedValue({
                data: {
                    check_runs: [
                        {
                            id: 5,
                            status: 'completed',
                            conclusion: 'stale',
                            completed_at: '2026-11-05T12:00:00Z',
                        },
                        {
                            id: 4,
                            status: 'completed',
                            conclusion: 'success',
                            completed_at: '2026-11-05T10:00:00Z',
                        },
                    ],
                },
            });

            await expect(
                service.findLatestCompletedCheckRun(params),
            ).resolves.toEqual(expect.objectContaining({ id: 4 }));
        });

        it("throws without calling GitHub when this deployment's App id is unknown, rather than reporting no run", async () => {
            mockGithubService.getGithubAppId.mockReturnValue(undefined);

            await expect(
                service.findLatestCompletedCheckRun(params),
            ).rejects.toThrow('API_GITHUB_APP_ID');
            expect(mockOctokit.checks.listForRef).not.toHaveBeenCalled();
        });

        it('returns null when no run has completed', async () => {
            mockOctokit.checks.listForRef.mockResolvedValue({
                data: { check_runs: [] },
            });

            await expect(
                service.findLatestCompletedCheckRun(params),
            ).resolves.toBeNull();
        });

        it('returns null under PAT auth without calling GitHub', async () => {
            mockGithubService.getGithubAuthDetails.mockResolvedValue({
                authMode: AuthMode.TOKEN,
            } as any);

            await expect(
                service.findLatestCompletedCheckRun(params),
            ).resolves.toBeNull();
            expect(mockOctokit.checks.listForRef).not.toHaveBeenCalled();
        });

        it('throws when GitHub fails, so the caller can tell an error from no run', async () => {
            mockOctokit.checks.listForRef.mockRejectedValue(new Error('boom'));

            await expect(
                service.findLatestCompletedCheckRun(params),
            ).rejects.toThrow('boom');
        });
    });

    describe('createCompletedCheckRun', () => {
        it('creates a completed check run carrying the given conclusion', async () => {
            mockOctokit.checks.create.mockResolvedValue({ data: { id: 77 } });

            const result = await service.createCompletedCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                headSha: 'queue-sha',
                name: 'Kody Code Review',
                conclusion: 'neutral',
                detailsUrl: 'https://github.com/run/2',
                output: { title: 'Code Review Complete', summary: 's' },
            });

            expect(mockOctokit.checks.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    owner: 'kodus-ai',
                    repo: 'kodus',
                    name: 'Kody Code Review',
                    head_sha: 'queue-sha',
                    status: 'completed',
                    conclusion: 'neutral',
                    details_url: 'https://github.com/run/2',
                    output: { title: 'Code Review Complete', summary: 's' },
                }),
            );
            expect(result).toBe(77);
        });

        it('posts nothing under PAT auth, which has no Checks API', async () => {
            mockGithubService.getGithubAuthDetails.mockResolvedValue({
                authMode: AuthMode.TOKEN,
            } as any);

            await expect(
                service.createCompletedCheckRun({
                    organizationAndTeamData: mockOrganizationAndTeamData,
                    repository: mockRepository,
                    headSha: 'queue-sha',
                    name: 'Kody Code Review',
                    conclusion: 'failure',
                    output: { title: 't', summary: 's' },
                }),
            ).resolves.toBeNull();
            expect(mockOctokit.checks.create).not.toHaveBeenCalled();
        });

        it('throws when GitHub fails', async () => {
            mockOctokit.checks.create.mockRejectedValue(new Error('boom'));

            await expect(
                service.createCompletedCheckRun({
                    organizationAndTeamData: mockOrganizationAndTeamData,
                    repository: mockRepository,
                    headSha: 'queue-sha',
                    name: 'Kody Code Review',
                    conclusion: 'success',
                    output: { title: 't', summary: 's' },
                }),
            ).rejects.toThrow('boom');
        });
    });
    describe('isChecksApiAvailable', () => {
        it.each([
            [AuthMode.OAUTH, true],
            [AuthMode.TOKEN, false],
        ])('with %s auth returns %s', async (authMode, expected) => {
            mockGithubService.getGithubAuthDetails.mockResolvedValue({
                authMode,
            } as any);

            await expect(
                service.isChecksApiAvailable(mockOrganizationAndTeamData),
            ).resolves.toBe(expected);
        });
    });

    describe('createCommitStatus', () => {
        const statusParams = {
            organizationAndTeamData: mockOrganizationAndTeamData,
            repository: { owner: 'acme', name: 'widgets' },
            sha: 'sha123',
            context: 'Kody Proof',
            description: 'No regressions in what was tested',
            targetUrl: 'https://app.kodus.test/runtime/runs/run-1',
        };

        // A required status passes only on success; a check passes on success, neutral or skipped.
        // So the state keeps what the check would do to a protected branch.
        it.each([
            [CheckStatus.QUEUED, undefined, 'pending'],
            [CheckStatus.IN_PROGRESS, undefined, 'pending'],
            [CheckStatus.COMPLETED, CheckConclusion.SUCCESS, 'success'],
            [CheckStatus.COMPLETED, CheckConclusion.NEUTRAL, 'success'],
            [CheckStatus.COMPLETED, CheckConclusion.SKIPPED, 'success'],
            [CheckStatus.COMPLETED, CheckConclusion.FAILURE, 'failure'],
            [CheckStatus.COMPLETED, CheckConclusion.ACTION_REQUIRED, 'pending'],
            [CheckStatus.COMPLETED, CheckConclusion.CANCELLED, 'error'],
            [CheckStatus.COMPLETED, CheckConclusion.TIMED_OUT, 'error'],
        ])('posts %s %s as the state %s', async (status, conclusion, state) => {
            mockGithubService.getGithubAuthDetails.mockResolvedValue({ authMode: AuthMode.TOKEN } as any);

            await expect(service.createCommitStatus({ ...statusParams, status, conclusion })).resolves.toBe('posted');

            expect(mockOctokit.repos.createCommitStatus).toHaveBeenCalledWith({
                owner: 'acme',
                repo: 'widgets',
                sha: 'sha123',
                state,
                context: 'Kody Proof',
                description: 'No regressions in what was tested',
                target_url: 'https://app.kodus.test/runtime/runs/run-1',
            });
        });

        it('cuts the description to the 140 characters GitHub accepts, and sends no target_url without one', async () => {
            await service.createCommitStatus({
                ...statusParams,
                targetUrl: undefined,
                description: 'x'.repeat(200),
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.SUCCESS,
            });

            const [sent] = mockOctokit.repos.createCommitStatus.mock.calls[0];
            expect(sent.description).toHaveLength(140);
            expect(sent.description.endsWith('…')).toBe(true);
            expect(sent).not.toHaveProperty('target_url');
        });

        it('throws on a completed status without a known conclusion, before calling GitHub', async () => {
            await expect(
                service.createCommitStatus({ ...statusParams, status: CheckStatus.COMPLETED, conclusion: undefined }),
            ).rejects.toBeInstanceOf(UnknownCheckConclusionError);
            expect(mockOctokit.repos.createCommitStatus).not.toHaveBeenCalled();
        });

        const githubError = (status: number, message: string, headers: Record<string, string> = {}) =>
            Object.assign(new Error(message), { status, response: { headers } });
        const post = () => service.createCommitStatus({ ...statusParams, status: CheckStatus.COMPLETED, conclusion: CheckConclusion.SUCCESS });

        // Behavior: a token that may not write commit statuses is told apart, so the Run page can say which permission to give.
        it.each([
            ['403 from a fine-grained token without the permission', githubError(403, 'Resource not accessible by personal access token')],
            ['any other 403', githubError(403, 'Forbidden')],
            ['404 with the same refusal', githubError(404, 'Resource not accessible by personal access token')],
        ])('answers permission_missing on %s', async (_case, error) => {
            mockOctokit.repos.createCommitStatus.mockRejectedValue(error);
            await expect(post()).resolves.toBe('permission_missing');
        });

        // Behavior: a refusal that can pass (rate limit, platform error, network, a bare 404) keeps the retry: the publisher counts it and tries again.
        it.each([
            ['a 403 secondary rate limit', githubError(403, 'You have exceeded a secondary rate limit')],
            ['a 403 with the rate limit spent', githubError(403, 'API rate limit exceeded', { 'x-ratelimit-remaining': '0' })],
            ['a 403 asking to retry later', githubError(403, 'Forbidden', { 'retry-after': '60' })],
            ['a 500', githubError(500, 'Server Error')],
            ['a network error', new Error('socket hang up')],
            ['a bare 404', githubError(404, 'Not Found')],
        ])('answers failed on %s', async (_case, error) => {
            mockOctokit.repos.createCommitStatus.mockRejectedValue(error);
            await expect(post()).resolves.toBe('failed');
        });
    });

    describe('findMergeQueueEntry', () => {
        const params = {
            organizationAndTeamData: mockOrganizationAndTeamData,
            repository: mockRepository,
            prNumber: 7,
        };

        it("returns the PR's own merge queue commit and the PR head, however deep the queue", async () => {
            mockOctokit.graphql.mockResolvedValue({
                repository: {
                    pullRequest: {
                        headRefOid: 'head-sha',
                        mergeQueueEntry: { headCommit: { oid: 'queue-sha' } },
                    },
                },
            });

            await expect(service.findMergeQueueEntry(params)).resolves.toEqual({
                queueSha: 'queue-sha',
                headSha: 'head-sha',
            });
            expect(mockOctokit.graphql).toHaveBeenCalledWith(
                expect.stringMatching(/headRefOid[\s\S]*mergeQueueEntry/),
                { owner: 'kodus-ai', name: 'kodus', number: 7 },
            );
            expect(mockOctokit.graphql).toHaveBeenCalledWith(
                expect.not.stringContaining('entries('),
                expect.anything(),
            );
        });

        it.each([
            ['the PR is not queued', { mergeQueueEntry: null }],
            ['the PR does not exist', null],
        ])('returns null when %s', async (_label, pullRequest) => {
            mockOctokit.graphql.mockResolvedValue({
                repository: { pullRequest },
            });

            await expect(
                service.findMergeQueueEntry(params),
            ).resolves.toBeNull();
        });

        it('turns only a GraphQL rate limit into a RateLimitError at the reset time, and rethrows other errors unchanged', async () => {
            const reset = Math.floor(Date.now() / 1000) + 900;
            mockOctokit.graphql.mockRejectedValue(
                Object.assign(new Error('API rate limit exceeded'), {
                    name: 'GraphqlResponseError',
                    errors: [
                        {
                            type: 'RATE_LIMITED',
                            message: 'API rate limit exceeded',
                        },
                    ],
                    headers: { 'x-ratelimit-reset': String(reset) },
                }),
            );

            const error = await service
                .findMergeQueueEntry(params)
                .catch((e) => e);

            expect(isRateLimitError(error)).toBe(true);
            expect(error.resetAt.getTime()).toBe(reset * 1000);

            const original = Object.assign(new Error('Something went wrong'), {
                name: 'GraphqlResponseError',
                errors: [{ type: 'INTERNAL', message: 'x' }],
            });
            mockOctokit.graphql.mockRejectedValue(original);

            await expect(service.findMergeQueueEntry(params)).rejects.toBe(
                original,
            );
        });
    });
});
