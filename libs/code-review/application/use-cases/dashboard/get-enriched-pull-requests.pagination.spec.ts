// @ts-nocheck
import { GetEnrichedPullRequestsUseCase } from './get-enriched-pull-requests.use-case';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';

/**
 * A page must start where the previous page STOPPED READING, not where it
 * stopped emitting.
 *
 * `execute` fills a page by looping: it asks the repository for `take: limit`
 * executions, drops the ones that fail a post-query filter (author policy, a
 * PR whose Mongo doc was pruned, needsAttention, author, severity, category,
 * hasSentSuggestions) and asks again until it has `limit` rows to return. One
 * page of 30 rows can therefore consume 60, 90, 300 executions.
 *
 * The offset for the next page did not know that. `initialSkip = (page - 1) *
 * limit` assumes each page consumes exactly `limit` executions, so page 2
 * restarted at execution 30 — inside the window page 1 had already served.
 * Every execution between `limit` and "what page 1 actually read" came back a
 * second time.
 *
 * It hid because the client de-duplicates: `useInfinitePullRequestExecutions`
 * collapses pages into a Map keyed by execution id, so the repeats overwrite
 * instead of stacking. What the user sees is an infinite scroll that fetches a
 * full page and grows by a handful of rows — and `getNextPageParam` keeps
 * paging because it measures the raw page length, not how many rows were new.
 *
 * The fix is a cursor: the response carries the position of the last execution
 * actually read, and the next page resumes from it.
 */

const BASE = Date.UTC(2026, 0, 15, 12, 0, 0);
// Not a multiple of the page size, so the final batch comes back short. That
// is how a keyset scan learns it is finished; with an exact multiple the last
// full batch is indistinguishable from a middle one and the client pays one
// extra empty request to find out.
const TOTAL = 250;

// Distinct createdAt per row (strictly descending) so a keyset cursor is
// unambiguous, and one PR per execution so nothing here depends on how
// repeated reviews of the same PR are grouped.
const ALL_EXECUTIONS = Array.from({ length: TOTAL }, (_, i) => ({
    uuid: `exec-${String(i).padStart(3, '0')}`,
    createdAt: new Date(BASE - i * 60_000),
    updatedAt: new Date(BASE - i * 60_000),
    status: 'success',
    errorMessage: null,
    origin: 'webhook',
    pullRequestNumber: 1000 + i,
    repositoryId: 'repo-1',
    dataExecution: {},
}));

// Only every other execution survives enrichment: the odd ones have no Mongo
// document, which is the `continue` at the top of the try block. Filling 30
// rows therefore reads 60 executions — exactly the drift the offset ignored.
const hasMongoDoc = (prNumber: number) => prNumber % 2 === 0;

const makePrDoc = (prNumber: number) => ({
    uuid: `pr-${prNumber}`,
    number: prNumber,
    title: `PR ${prNumber}`,
    status: 'open',
    merged: false,
    heavy: false,
    url: `https://example.test/pr/${prNumber}`,
    baseBranchRef: 'main',
    headBranchRef: `feat/${prNumber}`,
    repository: { id: 'repo-1', name: 'api' },
    openedAt: new Date(BASE),
    closedAt: null,
    createdAt: new Date(BASE),
    updatedAt: new Date(BASE),
    provider: 'github',
    user: { id: 'u1', username: 'dev', name: 'Dev' },
    isDraft: false,
    files: [],
});

const buildUseCase = () => {
    const findExecutions = jest.fn(async (params) => {
        const matching = params.pullRequestNumber
            ? ALL_EXECUTIONS.filter(
                  (run) => run.pullRequestNumber === params.pullRequestNumber,
              )
            : ALL_EXECUTIONS;
        let rows = matching;

        if (params.cursor) {
            const at = matching.findIndex((e) => e.uuid === params.cursor.uuid);
            rows = matching.slice(at + 1);
        } else {
            rows = matching.slice(params.skip ?? 0);
        }

        return {
            data: rows.slice(0, params.take ?? 30),
            total: TOTAL,
            distinctPrTotal: TOTAL,
        };
    });

    const useCase = Object.create(
        GetEnrichedPullRequestsUseCase.prototype,
    ) as GetEnrichedPullRequestsUseCase;

    Object.assign(useCase, {
        logger: {
            log: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn(),
        },
        request: { user: { organization: { uuid: 'org-1' } } },
        authorizationService: {
            ensure: jest.fn(),
            getRepositoryScope: jest.fn().mockResolvedValue(null),
        },
        automationExecutionService: {
            findPullRequestExecutionsByOrganizationAndTeam: findExecutions,
            findStandingApprovalDecisions: jest.fn().mockResolvedValue([]),
        },
        pullRequestsService: {
            findManyByNumbersAndRepositoryIds: jest.fn(async (criteria) =>
                criteria
                    .filter((c) => hasMongoDoc(c.number))
                    .map((c) => makePrDoc(c.number)),
            ),
            findSuggestionCountsByNumbersAndRepositoryIds: jest.fn(
                async () => new Map(),
            ),
            findPRNumbersByTitleAndOrganization: jest.fn(async () => []),
        },
        codeReviewExecutionService: {
            findManyByAutomationExecutionIds: jest.fn(async () => []),
        },
        integrationConfigService: {
            findIntegrationConfigFormatted: jest.fn(async () => []),
        },
        organizationParametersService: {
            findByKey: jest.fn(async () => null),
        },
    });

    return { useCase, findExecutions };
};

const idsOf = (response) =>
    response.data.map(
        (row) => row.executionId ?? row.automationExecution?.uuid,
    );

describe('GetEnrichedPullRequestsUseCase — paging across post-query filters', () => {
    it('skips count and timeline reads for batches rejected by author', async () => {
        const { useCase } = buildUseCase();
        const page = await useCase.execute({
            teamId: 't1',
            limit: 30,
            author: 'different-user',
        });
        expect(page.data).toEqual([]);
        expect(
            useCase.pullRequestsService.findManyByNumbersAndRepositoryIds,
        ).toHaveBeenCalled();
        expect(
            useCase.pullRequestsService
                .findSuggestionCountsByNumbersAndRepositoryIds,
        ).not.toHaveBeenCalled();
        expect(
            useCase.codeReviewExecutionService.findManyByAutomationExecutionIds,
        ).not.toHaveBeenCalled();
    });

    it('hydrates only existing PRs while keeping every eligible execution', async () => {
        const { useCase } = buildUseCase();
        const page = await useCase.execute({ teamId: 't1', limit: 30 });
        expect(page.data).toHaveLength(30);
        expect(
            useCase.pullRequestsService
                .findSuggestionCountsByNumbersAndRepositoryIds.mock.calls[0][0],
        ).toHaveLength(15);
        expect(
            useCase.codeReviewExecutionService.findManyByAutomationExecutionIds
                .mock.calls[0][0],
        ).toEqual(idsOf(page).slice(0, 15));
    });

    it('looks up the live head only for an explanation and logs provider failures without dropping history', async () => {
        const { useCase } = buildUseCase();
        const failure = Object.assign(new Error('provider unavailable'), {
            config: { headers: { Authorization: 'fixture-only' } },
        });
        const getPullRequest = jest
            .fn()
            .mockResolvedValueOnce({
                head: { sha: 'latest' },
                prURL: makePrDoc(1000).url,
            })
            .mockRejectedValueOnce(failure);
        const getTypeIntegration = jest.fn().mockResolvedValue('GITHUB');
        useCase.codeManagementService = { getPullRequest, getTypeIntegration };
        const query = {
            teamId: 't1',
            pullRequestNumber: 1000,
            repositoryId: 'repo-1',
        };
        const history = await useCase.execute(query);
        expect(useCase.authorizationService.ensure).toHaveBeenCalledWith({
            user: useCase.request.user,
            action: Action.Read,
            resource: ResourceType.PullRequests,
            repoIds: ['repo-1'],
        });
        expect(history.reviewIdentity).toEqual({
            repositoryId: 'repo-1',
            location: makePrDoc(1000).url,
            provider: 'GITHUB',
        });
        expect(history.currentHeadSha).toBeUndefined();
        expect(getPullRequest).not.toHaveBeenCalled();

        const first = await useCase.execute({ ...query, explain: 'true' });
        expect(first.currentHeadSha).toBe('latest');
        expect(getPullRequest).toHaveBeenCalledWith(
            {
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 't1',
                },
                repository: { id: 'repo-1', name: 'api' },
                prNumber: 1000,
            },
            'GITHUB',
        );

        const failed = await useCase.execute({ ...query, explain: 'true' });
        expect(failed.currentHeadSha).toBeUndefined();
        expect(failed.data).toHaveLength(1);
        expect(useCase.logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                error: expect.objectContaining({ message: failure.message }),
                metadata: expect.objectContaining({
                    organizationId: 'org-1',
                    teamId: 't1',
                    repositoryId: 'repo-1',
                    prNumber: 1000,
                }),
            }),
        );
        expect(useCase.logger.warn.mock.calls[0][0].error).not.toHaveProperty(
            'config',
        );
        getTypeIntegration.mockResolvedValue('GITLAB');
        const unrelated = await useCase.execute({ ...query, explain: 'true' });
        expect(unrelated.currentHeadSha).toBeUndefined();
        expect(getPullRequest).toHaveBeenCalledTimes(2);
    });

    it.each([undefined, 'true'])(
        'rejects history for an unauthorized repository with explain=%s',
        async (explain) => {
            const { useCase, findExecutions } = buildUseCase();
            const getPullRequest = jest.fn();
            useCase.codeManagementService = { getPullRequest };
            useCase.authorizationService.ensure.mockRejectedValue(
                new Error('Access denied to repository'),
            );

            await expect(
                useCase.execute({
                    teamId: 't1',
                    pullRequestNumber: 1000,
                    repositoryId: 'repo-1',
                    explain,
                }),
            ).rejects.toThrow('Access denied to repository');
            expect(findExecutions).not.toHaveBeenCalled();
            expect(getPullRequest).not.toHaveBeenCalled();
        },
    );

    it.each([undefined, 'azure-repositories', 'AZUREDEVOPS'])(
        'checks provider aliases or legacy provider %s against the exact PR location',
        async (provider) => {
            const { useCase } = buildUseCase();
            const url =
                'https://dev.azure.com/acme/project/_git/api/pullrequest/1000';
            const result = {
                ...makePrDoc(1000),
                provider,
                url: `${url}/?tab=files#discussion`,
            };
            const getPullRequest = jest
                .fn()
                .mockResolvedValueOnce({ head: { sha: 'live' }, prURL: url })
                .mockResolvedValueOnce({
                    head: { sha: 'unrelated' },
                    prURL: url.replace('dev.azure.com', 'azure.example'),
                });
            useCase.codeManagementService = {
                getTypeIntegration: jest.fn().mockResolvedValue('AZURE_REPOS'),
                getPullRequest,
            };
            useCase.pullRequestsService.findManyByNumbersAndRepositoryIds.mockResolvedValue(
                [result],
            );
            const query = {
                teamId: 't1',
                pullRequestNumber: 1000,
                repositoryId: 'repo-1',
                explain: 'true',
            };
            expect(await useCase.execute(query)).toMatchObject({
                currentHeadSha: 'live',
                reviewIdentity: {
                    repositoryId: 'repo-1',
                    location: url,
                    provider: 'AZURE_REPOS',
                },
            });
            expect(
                (await useCase.execute(query)).currentHeadSha,
            ).toBeUndefined();
        },
    );
    it('does not serve the same execution on two consecutive pages', async () => {
        const { useCase } = buildUseCase();

        const first = await useCase.execute({
            teamId: 't1',
            limit: 30,
            page: 1,
        });
        const firstIds = idsOf(first);
        expect(firstIds).toHaveLength(30);

        const second = await useCase.execute({
            teamId: 't1',
            limit: 30,
            // Resume from where page 1 stopped reading. Falls back to the page
            // offset when the caller has no cursor (page 1, or an old client).
            cursor: first.pagination.nextCursor,
        });

        const overlap = idsOf(second).filter((id) => firstIds.includes(id));
        expect(overlap).toEqual([]);
    });

    it('advances by a full page of new rows, not by what the offset guessed', async () => {
        const { useCase } = buildUseCase();

        const seen = new Set<string>();
        let cursor: string | undefined;

        for (let i = 0; i < 3; i++) {
            const page = await useCase.execute({
                teamId: 't1',
                limit: 30,
                cursor,
            });
            idsOf(page).forEach((id) => seen.add(id));
            cursor = page.pagination.nextCursor;
        }

        // Three pages of 30 must be 90 distinct rows. Under the offset bug the
        // second and third pages largely repeated the first.
        expect(seen.size).toBe(90);
    });

    it('reports the cursor of the last execution READ, not the last emitted', async () => {
        const { useCase } = buildUseCase();

        const page = await useCase.execute({
            teamId: 't1',
            limit: 30,
            page: 1,
        });

        // The 30th surviving row is exec-058 (every other execution is
        // dropped), and the page stops there — exec-059 was never read. So the
        // resume point is exec-058: past the 30 executions a page offset would
        // have assumed, and not one row further than what was actually served.
        expect(page.pagination.nextCursor).toBeDefined();
        const resumeUuid = JSON.parse(
            Buffer.from(page.pagination.nextCursor, 'base64url').toString(),
        ).uuid;
        expect(resumeUuid).toBe('exec-058');
    });

    it('advances past a batch the author policy rejected whole', async () => {
        // A batch where NO PR passes the policy short-circuits before the
        // per-execution loop, so nothing there records what was read. Left
        // alone it re-requests the same window forever: the page never fills,
        // the cursor never moves, and the request hangs on the database rather
        // than on anything visible.
        const { useCase, findExecutions } = buildUseCase();

        const page = await useCase.execute({
            teamId: 't1',
            limit: 30,
            // 'excluded' with no exclusions configured admits nobody, so every
            // batch is rejected in full.
            authorPolicy: 'excluded',
        });

        expect(page.data).toHaveLength(0);
        expect(page.pagination.hasNextPage).toBe(false);

        // 250 executions in batches of 30 → 9 reads, then the short batch ends
        // it. A cursor that did not advance would still be on read 1.
        expect(findExecutions).toHaveBeenCalledTimes(9);

        const uuids = findExecutions.mock.calls.map((c) => c[0].cursor?.uuid);
        expect(new Set(uuids).size).toBe(uuids.length);
    });

    it('stops paging when the source is exhausted', async () => {
        const { useCase } = buildUseCase();

        let cursor: string | undefined;
        let pages = 0;
        let rows = 0;

        for (;;) {
            const page = await useCase.execute({
                teamId: 't1',
                limit: 30,
                cursor,
            });
            pages++;
            cursor = page.pagination.nextCursor;
            rows += page.data.length;
            if (!page.pagination.hasNextPage || pages > 10) break;
        }

        // 250 executions, every other one enrichable → 125 rows → four full
        // pages and a short fifth that ends the scroll. Before the cursor this
        // loop hit the safety cap: every request restarted at page 1.
        expect(pages).toBe(5);
        expect(rows).toBe(125);
    });
});
