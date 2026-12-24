import { GetEnrichedPullRequestsUseCase } from './get-enriched-pull-requests.use-case';

type Author = { id: string; username: string; name: string } | null;

// A pull request saved while the git host refused the credential can have no
// author: the host lookup that names it was refused too.
const execution = {
    uuid: 'exec-1',
    createdAt: new Date('2026-01-15T12:00:00Z'),
    updatedAt: new Date('2026-01-15T12:00:00Z'),
    status: 'skipped',
    errorMessage: 'Git Provider Rejected the Credential',
    origin: 'webhook',
    pullRequestNumber: 5,
    repositoryId: 'repo-1',
    dataExecution: {},
};

const prDoc = (user: Author) => ({
    uuid: 'pr-5',
    number: 5,
    title: 'PR 5',
    status: 'open',
    merged: false,
    url: 'https://example.test/pr/5',
    baseBranchRef: 'main',
    headBranchRef: 'feat/5',
    repository: { id: 'repo-1', name: 'api' },
    openedAt: new Date('2026-01-15T12:00:00Z'),
    closedAt: null,
    createdAt: new Date('2026-01-15T12:00:00Z'),
    updatedAt: new Date('2026-01-15T12:00:00Z'),
    provider: 'GITLAB',
    user,
    isDraft: false,
    files: [],
});

const buildUseCase = (user: Author) => {
    const useCase = Object.create(
        GetEnrichedPullRequestsUseCase.prototype,
    ) as GetEnrichedPullRequestsUseCase;
    const logger = {
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    };

    Object.assign(useCase, {
        logger,
        request: { user: { organization: { uuid: 'org-1' } } },
        authorizationService: {
            ensure: jest.fn(),
            getRepositoryScope: jest.fn().mockResolvedValue(null),
        },
        automationExecutionService: {
            findPullRequestExecutionsByOrganizationAndTeam: jest
                .fn()
                .mockResolvedValue({
                    data: [execution],
                    total: 1,
                    distinctPrTotal: 1,
                }),
            findStandingApprovalDecisions: jest.fn().mockResolvedValue([]),
        },
        pullRequestsService: {
            findManyByNumbersAndRepositoryIds: jest
                .fn()
                .mockResolvedValue([prDoc(user)]),
            findSuggestionCountsByNumbersAndRepositoryIds: jest
                .fn()
                .mockResolvedValue(new Map()),
            findPRNumbersByTitleAndOrganization: jest
                .fn()
                .mockResolvedValue([]),
        },
        codeReviewExecutionService: {
            findManyByAutomationExecutionIds: jest.fn().mockResolvedValue([]),
        },
        integrationConfigService: {
            findIntegrationConfigFormatted: jest.fn().mockResolvedValue([]),
        },
        organizationParametersService: {
            findByKey: jest.fn().mockResolvedValue(null),
        },
    });

    return { useCase, logger };
};

describe('GetEnrichedPullRequestsUseCase: a pull request saved with no author', () => {
    it('is listed with an empty author', async () => {
        const { useCase, logger } = buildUseCase(null);

        const page = await useCase.execute({ teamId: 't1', limit: 30 });

        expect(page.data).toHaveLength(1);
        expect(page.data[0]).toEqual(
            expect.objectContaining({
                prNumber: 5,
                executionId: 'exec-1',
                author: {
                    id: undefined,
                    username: undefined,
                    name: undefined,
                },
            }),
        );
        expect(logger.error).not.toHaveBeenCalled();
    });

    it('still carries the author when the document has one', async () => {
        const { useCase } = buildUseCase({
            id: 'u1',
            username: 'dev',
            name: 'Dev',
        });

        const page = await useCase.execute({ teamId: 't1', limit: 30 });

        expect(page.data[0].author).toEqual({
            id: 'u1',
            username: 'dev',
            name: 'Dev',
        });
    });
});
