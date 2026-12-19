import { KODY_CHECK_RUN_NAME } from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';
import {
    CheckConclusion,
    CheckStatus,
} from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';
import { ForgejoChecksService } from '@libs/platform/infrastructure/adapters/services/forgejo/forgejo-checks.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    }),
}));

jest.mock('@llamaduck/forgejo-ts', () => ({
    repoCreateStatus: jest.fn().mockResolvedValue({ data: { id: 42 } }),
    repoGetCombinedStatusByRef: jest.fn(),
}));

import {
    repoCreateStatus,
    repoGetCombinedStatusByRef,
} from '@llamaduck/forgejo-ts';
import { createClient } from '@llamaduck/forgejo-ts/client';

const mockRepoCreateStatus = repoCreateStatus as jest.Mock;
const mockRepoGetCombinedStatusByRef = repoGetCombinedStatusByRef as jest.Mock;

describe('ForgejoChecksService', () => {
    let service: ForgejoChecksService;
    let mockGetAuthDetails: jest.Mock;
    let mockCreateForgejoClient: jest.Mock;

    const mockAuthDetail = {
        accessToken: 'encrypted-token',
        host: 'https://git.example.com',
    };

    const mockOrganizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };

    const mockRepository = {
        owner: 'myorg',
        name: 'myrepo',
    };

    beforeEach(() => {
        jest.clearAllMocks();
        mockRepoCreateStatus.mockResolvedValue({ data: { id: 42 } });

        mockGetAuthDetails = jest.fn().mockResolvedValue(mockAuthDetail);
        mockCreateForgejoClient = jest.fn().mockReturnValue({});

        service = new ForgejoChecksService({
            getAuthDetails: mockGetAuthDetails,
            createForgejoClient: mockCreateForgejoClient,
        } as unknown as ConstructorParameters<typeof ForgejoChecksService>[0]);
    });

    describe('createCheckRun', () => {
        it('should post a pending commit status with Kodus Code Review context', async () => {
            const result = await service.createCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                headSha: 'abc123def456',
                status: CheckStatus.IN_PROGRESS,
                name: KODY_CHECK_RUN_NAME,
                output: {
                    title: 'Code Review In Progress',
                    summary: 'Analyzing changes...',
                },
            });

            expect(result).toBe('sha:abc123def456');
            expect(mockRepoCreateStatus).toHaveBeenCalledWith(
                expect.objectContaining({
                    path: {
                        owner: 'myorg',
                        repo: 'myrepo',
                        sha: 'abc123def456',
                    },
                    body: expect.objectContaining({
                        state: 'pending',
                        context: 'Kodus Code Review',
                        description: 'Code Review In Progress',
                        target_url:
                            'https://git.example.com/myorg/myrepo/commit/abc123def456',
                    }),
                }),
            );
        });

        it('should use output.summary as description when title is empty', async () => {
            await service.createCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                headSha: 'abc123',
                status: CheckStatus.IN_PROGRESS,
                name: 'test',
                output: { title: '', summary: 'Fallback summary' },
            });

            expect(mockRepoCreateStatus).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        description: 'Fallback summary',
                    }),
                }),
            );
        });

        it('should return null when auth details are unavailable', async () => {
            mockGetAuthDetails.mockResolvedValue(null);

            const result = await service.createCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                headSha: 'abc123',
                status: CheckStatus.IN_PROGRESS,
                name: 'test',
                output: { title: 'Test', summary: '' },
            });

            expect(result).toBeNull();
        });

        it('should return null on API error', async () => {
            mockRepoCreateStatus.mockRejectedValue(new Error('API failure'));

            const result = await service.createCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                headSha: 'abc123',
                status: CheckStatus.IN_PROGRESS,
                name: 'test',
                output: { title: 'Test', summary: '' },
            });

            expect(result).toBeNull();
        });
    });

    describe('isCheckRunOpen', () => {
        const params = {
            organizationAndTeamData: mockOrganizationAndTeamData,
            repository: mockRepository,
            checkRunId: 'sha:abc123def456',
        };

        // Queued pages must not leak into the next test.
        beforeEach(() => mockRepoGetCombinedStatusByRef.mockReset());

        const logger = () =>
            (service as unknown as { logger: { warn: jest.Mock } }).logger;

        const statuses = (...entries: Array<[string, string]>) => ({
            data: {
                statuses: entries.map(([context, status]) => ({
                    context,
                    status,
                })),
            },
        });

        // A full page of other contexts, newer than the Kodus status.
        const otherContexts = (page: number) =>
            statuses(
                ...Array.from({ length: 50 }, (_, i): [string, string] => [
                    `ci/job-${page}-${i}`,
                    'success',
                ]),
            );

        const readOfPage = (page: number) => ({
            client: {},
            throwOnError: true,
            path: {
                owner: 'myorg',
                repo: 'myrepo',
                ref: 'abc123def456',
            },
            query: { page, limit: 50 },
        });

        it.each([
            ['pending', true],
            ['success', false],
            ['failure', false],
            ['error', false],
            ['warning', false],
            ['skipped', false],
        ])('reads a %s Kodus status as open: %s', async (status, open) => {
            mockRepoGetCombinedStatusByRef.mockResolvedValue(
                statuses(
                    ['ci/build', 'pending'],
                    ['Kodus Code Review', status],
                ),
            );

            await expect(service.isCheckRunOpen(params)).resolves.toBe(open);
            expect(mockRepoGetCombinedStatusByRef).toHaveBeenCalledTimes(1);
            expect(mockRepoGetCombinedStatusByRef).toHaveBeenCalledWith(
                readOfPage(1),
            );
        });

        it.each([
            ['an unknown state', { status: 'running' }],
            ['no state', {}],
        ])('cannot tell from a Kodus status with %s', async (_shape, entry) => {
            mockRepoGetCombinedStatusByRef.mockResolvedValue({
                data: {
                    statuses: [
                        { context: 'ci/build', status: 'success' },
                        { context: 'Kodus Code Review', ...entry },
                    ],
                },
            });

            await expect(service.isCheckRunOpen(params)).resolves.toBeNull();
        });

        it.each([
            ['pending', true],
            ['success', false],
        ])(
            'finds a %s Kodus status behind a page of newer contexts',
            async (status, open) => {
                mockRepoGetCombinedStatusByRef
                    .mockResolvedValueOnce(otherContexts(1))
                    .mockResolvedValueOnce(
                        statuses(
                            ['ci/lint', 'success'],
                            ['Kodus Code Review', status],
                        ),
                    );

                await expect(service.isCheckRunOpen(params)).resolves.toBe(
                    open,
                );
                expect(mockRepoGetCombinedStatusByRef).toHaveBeenCalledTimes(2);
                expect(mockRepoGetCombinedStatusByRef).toHaveBeenNthCalledWith(
                    2,
                    readOfPage(2),
                );
            },
        );

        // A page past the end is an empty combined status: `statuses` is null
        // on Forgejo 17 and an empty list on later versions.
        it.each([
            ['null', { statuses: null, total_count: 0 }],
            ['an empty list', { statuses: [], total_count: 0 }],
        ])(
            'reads a commit with no Kodus status as closed, once a page has %s statuses',
            async (_shape, endOfPages) => {
                mockRepoGetCombinedStatusByRef
                    .mockResolvedValueOnce(otherContexts(1))
                    .mockResolvedValueOnce(statuses(['ci/build', 'pending']))
                    .mockResolvedValueOnce({ data: endOfPages })
                    .mockResolvedValueOnce(otherContexts(1));

                await expect(service.isCheckRunOpen(params)).resolves.toBe(
                    false,
                );
                // Page 1 again before concluding the status is absent.
                expect(mockRepoGetCombinedStatusByRef).toHaveBeenCalledTimes(4);
                expect(mockRepoGetCombinedStatusByRef).toHaveBeenLastCalledWith(
                    readOfPage(1),
                );
            },
        );

        it('reads a commit without other statuses as closed in one call', async () => {
            mockRepoGetCombinedStatusByRef.mockResolvedValueOnce({
                data: { statuses: null, total_count: 0 },
            });

            await expect(service.isCheckRunOpen(params)).resolves.toBe(false);
            expect(mockRepoGetCombinedStatusByRef).toHaveBeenCalledTimes(1);
        });

        // Re-posting a context moves it to page 1, behind the scan.
        it('finds a Kodus status re-posted while later pages were read', async () => {
            mockRepoGetCombinedStatusByRef
                .mockResolvedValueOnce(otherContexts(1))
                .mockResolvedValueOnce({ data: { statuses: null } })
                .mockResolvedValueOnce(
                    statuses(
                        ['Kodus Code Review', 'pending'],
                        ['ci/lint', 'success'],
                    ),
                );

            await expect(service.isCheckRunOpen(params)).resolves.toBe(true);
            expect(mockRepoGetCombinedStatusByRef).toHaveBeenCalledTimes(3);
        });

        it('cannot tell once reading the pages takes longer than 30 seconds', async () => {
            const now = jest
                .spyOn(Date, 'now')
                .mockReturnValueOnce(0)
                .mockReturnValue(30_001);
            mockRepoGetCombinedStatusByRef.mockImplementation(
                async ({ query }: { query: { page: number } }) =>
                    otherContexts(query.page),
            );

            await expect(service.isCheckRunOpen(params)).resolves.toBeNull();
            expect(mockRepoGetCombinedStatusByRef).toHaveBeenCalledTimes(1);
            expect(logger().warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message:
                        'Reading the Forgejo commit statuses ran out of time',
                    metadata: expect.objectContaining({
                        pagesRead: 1,
                        statusesRead: 50,
                    }),
                }),
            );
            now.mockRestore();
        });

        it.each([
            ['no statuses field', {}],
            ['a body that is not a combined status', '<html>proxy</html>'],
            ['no body', undefined],
        ])('cannot tell from a page with %s', async (_shape, unreadable) => {
            mockRepoGetCombinedStatusByRef
                .mockResolvedValueOnce(otherContexts(1))
                .mockResolvedValueOnce({ data: unreadable });

            await expect(service.isCheckRunOpen(params)).resolves.toBeNull();
            expect(mockRepoGetCombinedStatusByRef).toHaveBeenCalledTimes(2);
        });

        it('cannot tell after 20 full pages without the Kodus status', async () => {
            mockRepoGetCombinedStatusByRef.mockImplementation(
                async ({ query }: { query: { page: number } }) =>
                    otherContexts(query.page),
            );

            await expect(service.isCheckRunOpen(params)).resolves.toBeNull();
            expect(mockRepoGetCombinedStatusByRef).toHaveBeenCalledTimes(20);
            expect(logger().warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message:
                        'Forgejo commit status not found within the pages read',
                    metadata: expect.objectContaining({
                        pagesRead: 20,
                        statusesRead: 1000,
                    }),
                }),
            );
        });

        it('cannot tell when a later page fails', async () => {
            mockRepoGetCombinedStatusByRef
                .mockResolvedValueOnce(otherContexts(1))
                .mockRejectedValueOnce(new Error('ECONNRESET'));

            await expect(service.isCheckRunOpen(params)).resolves.toBeNull();
        });

        it('cannot tell without the head SHA in the id', async () => {
            await expect(
                service.isCheckRunOpen({ ...params, checkRunId: 42 }),
            ).resolves.toBeNull();
            expect(mockRepoGetCombinedStatusByRef).not.toHaveBeenCalled();
        });

        it('cannot tell without auth details', async () => {
            mockGetAuthDetails.mockResolvedValue(null);

            await expect(service.isCheckRunOpen(params)).resolves.toBeNull();
        });

        it('cannot tell when Forgejo does not answer', async () => {
            mockRepoGetCombinedStatusByRef.mockRejectedValue(
                new Error('ECONNRESET'),
            );

            await expect(service.isCheckRunOpen(params)).resolves.toBeNull();
        });
    });

    describe('updateCheckRun', () => {
        it('should repost with success state and "Code Review Complete" description', async () => {
            const result = await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 'sha:abc123def456',
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.SUCCESS,
                output: {
                    title: 'Code Review Complete',
                    summary: 'No issues found',
                },
            });

            expect(result).toBe(true);
            expect(mockRepoCreateStatus).toHaveBeenCalledWith(
                expect.objectContaining({
                    path: expect.objectContaining({ sha: 'abc123def456' }),
                    body: expect.objectContaining({
                        state: 'success',
                        context: 'Kodus Code Review',
                        description: 'Code Review Complete',
                        target_url:
                            'https://git.example.com/myorg/myrepo/commit/abc123def456',
                    }),
                }),
            );
        });

        it('should repost with failure state and description', async () => {
            const result = await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 'sha:abc123',
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.FAILURE,
            });

            expect(result).toBe(true);
            expect(mockRepoCreateStatus).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        state: 'failure',
                        description: 'Code Review Failed',
                        target_url:
                            'https://git.example.com/myorg/myrepo/commit/abc123',
                    }),
                }),
            );
        });

        it('posts a partial review as success so a required check still passes', async () => {
            const result = await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 'sha:abc123',
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.NEUTRAL,
            });

            expect(result).toBe(true);
            expect(mockRepoCreateStatus).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        state: 'success',
                        description: 'Code Review Completed with Warnings',
                    }),
                }),
            );
        });

        it('posts a skipped review as success with the skipped description', async () => {
            const result = await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 'sha:abc123',
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.SKIPPED,
            });

            expect(result).toBe(true);
            expect(mockRepoCreateStatus).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        state: 'success',
                        description: 'Code Review Skipped',
                    }),
                }),
            );
        });

        it('should use output.title as description when provided mid-pipeline', async () => {
            const result = await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 'sha:abc123',
                status: CheckStatus.IN_PROGRESS,
                output: { title: 'PR-Level Analysis', summary: '' },
            });

            expect(result).toBe(true);
            expect(mockRepoCreateStatus).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        state: 'pending',
                        description: 'PR-Level Analysis',
                    }),
                }),
            );
        });

        it('should return false when checkRunId does not contain SHA', async () => {
            const result = await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 42,
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.SUCCESS,
            });

            expect(result).toBe(false);
        });

        it('should return false when auth details are unavailable', async () => {
            mockGetAuthDetails.mockResolvedValue(null);

            const result = await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 'sha:abc123',
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.SUCCESS,
            });

            expect(result).toBe(false);
        });

        it('returns false when the Forgejo SDK cannot post the status', async () => {
            mockRepoCreateStatus.mockImplementationOnce(
                jest.requireActual('@llamaduck/forgejo-ts').repoCreateStatus,
            );
            const transport = jest
                .fn()
                .mockRejectedValue(new Error('Network error'));
            mockCreateForgejoClient.mockReturnValue(
                createClient({
                    baseURL: mockAuthDetail.host,
                    adapter: transport,
                }),
            );

            const result = await service.updateCheckRun({
                organizationAndTeamData: mockOrganizationAndTeamData,
                repository: mockRepository,
                checkRunId: 'sha:abc123',
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.SUCCESS,
            });

            expect(transport).toHaveBeenCalledTimes(1);
            expect(result).toBe(false);
        });
    });
});
