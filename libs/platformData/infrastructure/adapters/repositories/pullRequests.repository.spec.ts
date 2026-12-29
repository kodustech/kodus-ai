import { PullRequestsRepository } from './pullRequests.repository';
import type { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { MONGO_QUERY_MAX_TIME_MS } from '@libs/core/infrastructure/database/mongo/query-timeout';
import {
    MAX_PATCH_BYTES_PER_FILE,
    TRUNCATED_DIFF_MARKER,
} from '@libs/platformData/domain/pullRequests/utils/diff-budget';

/**
 * Regression coverage for the cross-organization data leak that allowed
 * mutations on PR#X / repo "foo" of org A to land on PR#X / repo "foo" of
 * org B (because Mongo filters were missing organizationId).
 *
 * If any of these tests fails, someone has either dropped the organizationId
 * filter on a write/read path that needs it, or has stopped propagating the
 * organizationAndTeamData parameter — either of which reopens the leak.
 */
describe('PullRequestsRepository — multi-tenant filter coverage', () => {
    const ORG: OrganizationAndTeamData = {
        organizationId: 'org-A',
        teamId: 'team-1',
    };

    let model: any;
    let repo: PullRequestsRepository;
    let findOneAndUpdate: jest.Mock;
    let aggregate: jest.Mock;
    let exec: jest.Mock;

    beforeEach(() => {
        exec = jest.fn().mockResolvedValue(null);
        findOneAndUpdate = jest.fn().mockReturnValue({ exec });
        aggregate = jest.fn().mockReturnValue({
            exec,
            option() {
                return this;
            },
        });

        model = {
            findOneAndUpdate,
            aggregate,
        };

        // The repository only depends on the `pullRequestsModel` field,
        // so constructing without Nest DI keeps the test focused.
        repo = new PullRequestsRepository(model as any);
    });

    describe("Kody's change request", () => {
        const T1 = '2026-11-11T17:23:13.000Z';
        const target = {
            'organizationId': 'org-A',
            'repository.id': 'repo-alpha',
            'number': 7,
        };

        it('records a request on the targeted PR, adding to an earlier one', async () => {
            model.updateOne = jest.fn().mockResolvedValue({ matchedCount: 1 });

            await expect(
                repo.recordKodyChangeRequest('org-A', 'repo-alpha', 7, {
                    requestedAt: T1,
                    commentIds: ['101', '102'],
                    suggestionIds: ['s-1', 's-2'],
                    findingComments: [
                        { suggestionId: 's-1', commentId: '101' },
                    ],
                }),
            ).resolves.toBe(true);

            expect(model.updateOne).toHaveBeenCalledWith(target, {
                $set: { 'kodyChangeRequest.requestedAt': T1 },
                $addToSet: {
                    'kodyChangeRequest.commentIds': { $each: ['101', '102'] },
                    'kodyChangeRequest.suggestionIds': {
                        $each: ['s-1', 's-2'],
                    },
                    'kodyChangeRequest.findingComments': {
                        $each: [{ suggestionId: 's-1', commentId: '101' }],
                    },
                },
            });
        });

        it('says when no PR matched', async () => {
            model.updateOne = jest.fn().mockResolvedValue({ matchedCount: 0 });

            await expect(
                repo.recordKodyChangeRequest('org-A', 'repo-alpha', 7, {
                    requestedAt: T1,
                    commentIds: ['101'],
                    suggestionIds: ['s-1'],
                    findingComments: [],
                }),
            ).resolves.toBe(false);
        });

        it('adds a summary only to the request made at that time', async () => {
            model.updateOne = jest
                .fn()
                .mockResolvedValueOnce({ matchedCount: 1 })
                .mockResolvedValueOnce({ matchedCount: 0 });

            await expect(
                repo.addKodyChangeRequestSummary(
                    'org-A',
                    'repo-alpha',
                    7,
                    T1,
                    'd-1',
                ),
            ).resolves.toBe(true);
            await expect(
                repo.addKodyChangeRequestSummary(
                    'org-A',
                    'repo-alpha',
                    7,
                    T1,
                    'd-1',
                ),
            ).resolves.toBe(false);

            expect(model.updateOne).toHaveBeenCalledWith(
                { ...target, 'kodyChangeRequest.requestedAt': T1 },
                {
                    $addToSet: { 'kodyChangeRequest.summaryCommentIds': 'd-1' },
                },
            );
        });

        it('forgets only the request it was handed, by unsetting the field', async () => {
            model.updateOne = jest
                .fn()
                .mockResolvedValueOnce({ modifiedCount: 1 })
                .mockResolvedValueOnce({ modifiedCount: 0 });

            await expect(
                repo.clearKodyChangeRequest('org-A', 'repo-alpha', 7, T1),
            ).resolves.toBe(true);
            // A request made again since: another `requestedAt`, no match.
            await expect(
                repo.clearKodyChangeRequest('org-A', 'repo-alpha', 7, T1),
            ).resolves.toBe(false);

            expect(model.updateOne).toHaveBeenCalledWith(
                { ...target, 'kodyChangeRequest.requestedAt': T1 },
                { $unset: { kodyChangeRequest: '' } },
            );
        });

        it('tells whether the open PR still carries the request it was handed', async () => {
            model.exists = jest
                .fn()
                .mockResolvedValueOnce({ _id: 'pr-7' })
                .mockResolvedValueOnce(null);

            await expect(
                repo.hasOpenKodyChangeRequest('org-A', 'repo-alpha', 7, T1),
            ).resolves.toBe(true);
            await expect(
                repo.hasOpenKodyChangeRequest('org-A', 'repo-alpha', 7, T1),
            ).resolves.toBe(false);

            expect(model.exists).toHaveBeenCalledWith({
                ...target,
                'status': 'open',
                'kodyChangeRequest.requestedAt': T1,
            });
        });

        it('lists the open PRs of one organization that carry a request, through its index', async () => {
            const listed = [{ number: 7 }];
            const query: any = {};
            query.lean = jest.fn().mockReturnValue(query);
            query.hint = jest.fn().mockReturnValue(query);
            query.maxTimeMS = jest.fn().mockReturnValue(query);
            query.exec = jest.fn().mockResolvedValue(listed);
            model.find = jest.fn().mockReturnValue(query);

            await expect(
                repo.findOpenPullRequestsWithKodyChangeRequest('org-A'),
            ).resolves.toBe(listed);

            expect(model.find).toHaveBeenCalledWith(
                {
                    'organizationId': 'org-A',
                    'kodyChangeRequest.requestedAt': { $exists: true },
                    'status': 'open',
                },
                {
                    '_id': 0,
                    'number': 1,
                    'provider': 1,
                    'repository.id': 1,
                    'repository.name': 1,
                    'kodyChangeRequest': 1,
                },
            );
            expect(query.hint).toHaveBeenCalledWith(
                'idx_org_kody_change_request',
            );
        });

        it('narrows the list to one PR when asked about it', async () => {
            const listed = [{ number: 7 }];
            const query: any = {};
            query.lean = jest.fn().mockReturnValue(query);
            query.hint = jest.fn().mockReturnValue(query);
            query.maxTimeMS = jest.fn().mockReturnValue(query);
            query.exec = jest.fn().mockResolvedValue(listed);
            model.find = jest.fn().mockReturnValue(query);

            await expect(
                repo.findOpenPullRequestsWithKodyChangeRequest('org-A', {
                    repositoryId: 'repo-alpha',
                    number: 7,
                }),
            ).resolves.toBe(listed);

            expect(model.find).toHaveBeenCalledTimes(1);
            expect(model.find).toHaveBeenCalledWith(
                {
                    'organizationId': 'org-A',
                    'kodyChangeRequest.requestedAt': { $exists: true },
                    'status': 'open',
                    'repository.id': 'repo-alpha',
                    'number': 7,
                },
                {
                    '_id': 0,
                    'number': 1,
                    'provider': 1,
                    'repository.id': 1,
                    'repository.name': 1,
                    'kodyChangeRequest': 1,
                },
            );
            expect(query.hint).toHaveBeenCalledWith(
                'idx_org_kody_change_request',
            );
            expect(query.maxTimeMS).toHaveBeenCalledWith(
                MONGO_QUERY_MAX_TIME_MS,
            );
        });
    });

    describe('setApprovalReasonDeliveryFailure', () => {
        it('scopes ordered writes and clears to the targeted PR', async () => {
            model.updateOne = jest.fn().mockResolvedValue({ matchedCount: 1 });
            const failure = {
                decision: 'hold' as const,
                reason: 'A person must approve.',
                occurredAt: '2026-10-24T00:00:00.000Z',
            };
            expect(
                await repo.setApprovalReasonDeliveryFailure(
                    'org-A',
                    'repo-alpha',
                    7,
                    failure,
                ),
            ).toBe(true);
            await repo.setApprovalReasonDeliveryFailure(
                'org-A',
                'repo-alpha',
                7,
                null,
                { expectedFailure: failure },
            );
            for (const [filter] of model.updateOne.mock.calls) {
                expect(filter).toMatchObject({
                    'organizationId': 'org-A',
                    'repository.id': 'repo-alpha',
                    'number': 7,
                });
            }
            expect(
                model.updateOne.mock.calls[0][1].$set
                    .approvalReasonDeliveryFailure,
            ).toEqual(failure);
            expect(
                model.updateOne.mock.calls[1][1].$set
                    .approvalReasonDeliveryFailure,
            ).toBeNull();
        });

        it('reports a missing PR when a failed delivery cannot be recorded', async () => {
            model.updateOne = jest.fn().mockResolvedValue({ matchedCount: 0 });

            expect(
                await repo.setApprovalReasonDeliveryFailure(
                    'org-A',
                    'repo-alpha',
                    7,
                    {
                        decision: 'hold',
                        reason: 'A person must approve.',
                        occurredAt: '2026-10-24T00:00:00.000Z',
                    },
                ),
            ).toBe(false);
        });
    });

    describe('appendPrLevelSuggestions (atomic append)', () => {
        it('pushes onto the resolved document and touches nothing else', async () => {
            // The document the identity lookup resolved is the target, and the
            // append happens in one statement: rebuilding the array from a
            // snapshot is what dropped a concurrent writer's append (#2076
            // review).
            findOneAndUpdate.mockResolvedValue(null);
            const entity = {
                uuid: 'pr-uuid',
                organizationId: 'org-A',
            } as any;

            await repo.appendPrLevelSuggestions(entity, [{ id: 'new' } as any]);

            expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
            const [filter, update, options] = findOneAndUpdate.mock.calls[0];
            expect(filter).toEqual({
                _id: 'pr-uuid',
                organizationId: 'org-A',
            });
            expect(update).toEqual({
                $push: { prLevelSuggestions: { $each: [{ id: 'new' }] } },
                $set: { updatedAt: expect.any(String) },
            });
            expect(options).toEqual({ returnDocument: 'after' });
        });
    });

    describe('findNumbersByRepositoryId (token-usage repo filter)', () => {
        const mockFind = (docs: Array<{ number: number }>) => {
            const findExec = jest.fn().mockResolvedValue(docs);
            const lean = jest.fn().mockReturnValue({ exec: findExec });
            const limit = jest.fn().mockReturnValue({ lean });
            const sort = jest.fn().mockReturnValue({ limit });
            model.find = jest.fn().mockReturnValue({ sort });
            return { find: model.find as jest.Mock, sort, limit };
        };

        it('filters by org + repository.id, projects only the number, and caps the result', async () => {
            const { find, sort, limit } = mockFind([
                { number: 7 },
                { number: 9 },
            ]);

            const numbers = await repo.findNumbersByRepositoryId(
                'org-A',
                'repo-alpha',
            );

            expect(numbers).toEqual([7, 9]);
            const [filter, projection] = find.mock.calls[0];
            expect(filter).toEqual({
                'organizationId': 'org-A',
                'repository.id': 'repo-alpha',
            });
            expect(projection).toEqual({ number: 1 });
            // Newest first, bounded so a huge repo can't blow up the $in.
            expect(sort).toHaveBeenCalledWith({ createdAt: -1 });
            expect(limit).toHaveBeenCalledWith(10_000);
        });

        it('bounds by createdAt when an `until` date is given', async () => {
            const { find } = mockFind([]);
            const until = new Date('2026-06-30');

            await repo.findNumbersByRepositoryId('org-A', 'r', until);

            expect(find.mock.calls[0][0]).toEqual({
                'organizationId': 'org-A',
                'repository.id': 'r',
                'createdAt': { $lte: until },
            });
        });
    });

    describe('findPRNumbersByTitleAndOrganization (PR list title search)', () => {
        it('matches the typed title as literal text, case-insensitive', async () => {
            // Chainable in any order, like the mongoose query it stands for.
            const query: Record<string, jest.Mock> = {
                exec: jest.fn().mockResolvedValue([]),
            };
            for (const method of ['hint', 'lean', 'maxTimeMS']) {
                query[method] = jest.fn(() => query);
            }
            model.find = jest.fn().mockReturnValue(query);

            await repo.findPRNumbersByTitleAndOrganization(
                'fix(api) .*',
                'org-A',
                ['r1'],
            );

            const [filter] = model.find.mock.calls[0];
            expect(filter).toEqual({
                'organizationId': 'org-A',
                'title': { $regex: 'fix\\(api\\) \\.\\*', $options: 'i' },
                'repository.id': { $in: ['r1'] },
            });
            // The escaped pattern is valid and matches only the literal text.
            const rx = new RegExp(filter.title.$regex, 'i');
            expect(rx.test('FIX(API) .* in billing')).toBe(true);
            expect(rx.test('fix api anything')).toBe(false);
        });
    });

    describe('findManyByNumbersAndRepositoryIds (PR list hydration)', () => {
        const mockFind = (docs: any[]) => {
            const findExec = jest.fn().mockResolvedValue(docs);
            const maxTimeMS = jest.fn().mockReturnValue({ exec: findExec });
            const lean = jest.fn().mockReturnValue({ maxTimeMS });
            model.find = jest.fn().mockReturnValue({ lean });
            return { find: model.find as jest.Mock, maxTimeMS };
        };

        it('reads each repository for its own numbers, not the numbers x repositories cross product', async () => {
            const { find, maxTimeMS } = mockFind([]);

            await repo.findManyByNumbersAndRepositoryIds(
                [
                    { number: 1, repositoryId: 'r1' },
                    { number: 2, repositoryId: 'r1' },
                    { number: 1, repositoryId: 'r2' },
                ],
                'org-A',
            );

            expect(find.mock.calls.map(([filter]) => filter)).toEqual([
                {
                    'organizationId': 'org-A',
                    'number': { $in: [1, 2] },
                    'repository.id': 'r1',
                },
                {
                    'organizationId': 'org-A',
                    'number': { $in: [1] },
                    'repository.id': 'r2',
                },
            ]);
            expect(find.mock.calls[0][1]).toEqual({
                files: 0,
                commits: 0,
                prLevelSuggestions: 0,
            });
            expect(maxTimeMS).toHaveBeenCalledWith(50_000);
        });

        it('returns what every repository read found', async () => {
            const { find } = mockFind([]);
            const exec = jest
                .fn()
                .mockResolvedValueOnce([
                    { number: 1, repository: { id: 'r1' } },
                    { number: 2, repository: { id: 'r1' } },
                ])
                .mockResolvedValueOnce([
                    { number: 1, repository: { id: 'r2' } },
                ]);
            find.mockReturnValue({
                lean: () => ({ maxTimeMS: () => ({ exec }) }),
            });

            const result = await repo.findManyByNumbersAndRepositoryIds(
                [
                    { number: 1, repositoryId: 'r1' },
                    { number: 2, repositoryId: 'r1' },
                    { number: 1, repositoryId: 'r2' },
                ],
                'org-A',
            );

            expect(
                result.map((pr: any) => `${pr.repository.id}:${pr.number}`),
            ).toEqual(['r1:1', 'r1:2', 'r2:1']);
        });

        it('runs the per-repository reads at most five at a time, not one after another', async () => {
            const { find } = mockFind([]);
            const pending: Array<() => void> = [];
            const exec = jest.fn(
                () =>
                    new Promise<any[]>((resolve) =>
                        pending.push(() => resolve([])),
                    ),
            );
            find.mockReturnValue({
                lean: () => ({ maxTimeMS: () => ({ exec }) }),
            });
            const flush = () => new Promise((r) => setImmediate(r));

            const call = repo.findManyByNumbersAndRepositoryIds(
                Array.from({ length: 7 }, (_, i) => ({
                    number: 1,
                    repositoryId: `r${i}`,
                })),
                'org-A',
            );
            await flush();
            expect(exec).toHaveBeenCalledTimes(5);

            while (pending.length) {
                pending.shift()!();
                await flush();
            }
            await call;
            expect(exec).toHaveBeenCalledTimes(7);
        });

        it('starts no further read once one has failed', async () => {
            const { find } = mockFind([]);
            const pending: Array<(error?: Error) => void> = [];
            const exec = jest.fn(
                () =>
                    new Promise<any[]>((resolve, reject) =>
                        pending.push((error) =>
                            error ? reject(error) : resolve([]),
                        ),
                    ),
            );
            find.mockReturnValue({
                lean: () => ({ maxTimeMS: () => ({ exec }) }),
            });
            const flush = () => new Promise((r) => setImmediate(r));

            const call = repo.findManyByNumbersAndRepositoryIds(
                Array.from({ length: 12 }, (_, i) => ({
                    number: 1,
                    repositoryId: `r${i}`,
                })),
                'org-A',
            );
            await flush();
            pending.shift()!(new Error('primary stepped down'));
            await expect(call).rejects.toThrow('primary stepped down');
            while (pending.length) {
                pending.shift()!();
                await flush();
            }

            // Five were in flight; none of the seven queued ones ran.
            expect(exec).toHaveBeenCalledTimes(5);
        });

        it('skips the query for an empty criteria list', async () => {
            const { find } = mockFind([]);
            expect(
                await repo.findManyByNumbersAndRepositoryIds([], 'org-A'),
            ).toEqual([]);
            expect(find).not.toHaveBeenCalled();
        });
    });

    describe('findPullRequestAuthorsOpenedSince', () => {
        it('bounds the scan by createdAt so the org+repo+createdAt index applies', async () => {
            const option = jest.fn().mockReturnValue({ exec });
            aggregate.mockReturnValue({ option });
            exec.mockResolvedValue([
                { _id: '{u1}', name: 'Ana', username: 'ana' },
            ]);
            const since = '2026-09-12T00:00:00.000Z';

            const authors = await repo.findPullRequestAuthorsOpenedSince(
                since,
                'org-A',
                ['r1'],
            );

            expect(authors).toEqual([
                { id: '{u1}', name: 'Ana', username: 'ana' },
            ]);
            const match = aggregate.mock.calls[0][0][0].$match;
            expect(match.organizationId).toBe('org-A');
            expect(match['repository.id']).toEqual({ $in: ['r1'] });
            expect(match.createdAt).toEqual({ $gte: new Date(since) });
            expect(match.openedAt).toEqual({ $gte: since });
            expect(option).toHaveBeenCalledWith({ maxTimeMS: 50_000 });
        });
    });

    describe('findPullRequestsWithDeliveredSuggestions', () => {
        const STAGES_AFTER_MATCH = [
            // The read fields only, before unwinding files and suggestions.
            {
                $project: {
                    'number': 1,
                    'organizationId': 1,
                    'status': 1,
                    'provider': 1,
                    'url': 1,
                    'repository.id': 1,
                    'repository.name': 1,
                    'files.suggestions.id': 1,
                    'files.suggestions.deliveryStatus': 1,
                    'files.suggestions.comment': 1,
                    'files.suggestions.implementationStatus': 1,
                    'approvalReasonDeliveryFailure': 1,
                },
            },
            { $unwind: '$files' },
            { $unwind: '$files.suggestions' },
            {
                $match: {
                    'files.suggestions.deliveryStatus': {
                        $in: [true, 'sent', 'implemented'],
                    },
                    'files.suggestions.comment.id': {
                        $exists: true,
                        $ne: null,
                    },
                },
            },
            {
                $group: {
                    _id: '$_id',
                    number: { $first: '$number' },
                    organizationId: { $first: '$organizationId' },
                    status: { $first: '$status' },
                    repositoryId: { $first: '$repository.id' },
                    repositoryName: { $first: '$repository.name' },
                    provider: { $first: '$provider' },
                    url: { $first: '$url' },
                    approvalReasonDeliveryFailure: {
                        $first: '$approvalReasonDeliveryFailure',
                    },
                    suggestions: {
                        $push: {
                            id: '$files.suggestions.id',
                            deliveryStatus: '$files.suggestions.deliveryStatus',
                            comment: '$files.suggestions.comment',
                            implementationStatus:
                                '$files.suggestions.implementationStatus',
                        },
                    },
                },
            },
            {
                $project: {
                    _id: 1,
                    number: 1,
                    organizationId: 1,
                    status: 1,
                    repository: {
                        id: '$repositoryId',
                        name: '$repositoryName',
                    },
                    provider: 1,
                    url: 1,
                    suggestions: 1,
                    approvalReasonDeliveryFailure: 1,
                },
            },
        ];

        it('reads by PR numbers with the whole pipeline, bounded in time', async () => {
            const option = jest.fn().mockReturnValue({ exec });
            aggregate.mockReturnValue({ option });
            exec.mockResolvedValue([]);

            await repo.findPullRequestsWithDeliveredSuggestions(
                'org-A',
                [1, 2],
                'open',
            );

            expect(aggregate).toHaveBeenCalledTimes(1);
            expect(aggregate.mock.calls[0][0]).toEqual([
                {
                    $match: {
                        organizationId: 'org-A',
                        number: { $in: [1, 2] },
                        status: 'open',
                    },
                },
                ...STAGES_AFTER_MATCH,
            ]);
            expect(option).toHaveBeenCalledTimes(1);
            expect(option).toHaveBeenCalledWith({ maxTimeMS: 50_000 });
        });

        it('reads each repository for its own numbers, in every requested state', async () => {
            const option = jest.fn().mockReturnValue({ exec });
            aggregate.mockReturnValue({ option });
            exec.mockResolvedValue([]);

            await repo.findPullRequestsWithDeliveredSuggestions(
                'org-A',
                [1, 2],
                ['open', 'closed'],
                [
                    { repositoryId: 'repo-a', number: 1 },
                    { repositoryId: 'repo-a', number: 2 },
                    { repositoryId: 'repo-b', number: 1 },
                ],
            );

            expect(aggregate.mock.calls.map(([pipeline]) => pipeline)).toEqual([
                [
                    {
                        $match: {
                            'organizationId': 'org-A',
                            'number': { $in: [1, 2] },
                            'repository.id': 'repo-a',
                            'status': { $in: ['open', 'closed'] },
                        },
                    },
                    ...STAGES_AFTER_MATCH,
                ],
                [
                    {
                        $match: {
                            'organizationId': 'org-A',
                            'number': { $in: [1] },
                            'repository.id': 'repo-b',
                            'status': { $in: ['open', 'closed'] },
                        },
                    },
                    ...STAGES_AFTER_MATCH,
                ],
            ]);
            expect(option.mock.calls).toEqual([
                [{ maxTimeMS: 50_000 }],
                [{ maxTimeMS: 50_000 }],
            ]);
        });
    });

    describe('findPullRequestsWithoutDeliveredSuggestionsForApproval', () => {
        it('reads each repository for at most 100 of its numbers, without loading file arrays', async () => {
            const failure = {
                decision: 'approve',
                reason: 'Approved by policy Docs.',
                occurredAt: '2026-11-10T12:00:00Z',
                reviewedHeadSha: 'head',
                reviewedBaseSha: 'base',
            };
            const findExec = jest
                .fn()
                .mockResolvedValueOnce([
                    {
                        _id: 'pr',
                        number: 1,
                        organizationId: 'org-A',
                        status: 'open',
                        provider: 'github',
                        repository: { id: 'repo-a', name: 'Repo A' },
                        approvalReasonDeliveryFailure: failure,
                    },
                ])
                .mockResolvedValue([]);
            const maxTimeMS = jest.fn().mockReturnValue({ exec: findExec });
            const lean = jest.fn().mockReturnValue({ maxTimeMS });
            const limit = jest.fn().mockReturnValue({ lean });
            const sort = jest.fn().mockReturnValue({ limit });
            model.find = jest.fn().mockReturnValue({ sort });
            // 101 PRs of repo-a and one of repo-b, which shares number 1.
            const refs = [
                ...Array.from({ length: 101 }, (_, index) => ({
                    repositoryId: 'repo-a',
                    pullRequestNumber: index + 1,
                })),
                { repositoryId: 'repo-b', pullRequestNumber: 1 },
            ];

            const results =
                await repo.findPullRequestsWithoutDeliveredSuggestionsForApproval(
                    'org-A',
                    refs,
                    'open',
                );

            const reads = model.find.mock.calls.map(([filter]) => [
                filter['repository.id'],
                filter.number.$in.length,
            ]);
            expect(reads).toEqual([
                ['repo-a', 100],
                ['repo-a', 1],
                ['repo-b', 1],
            ]);
            const [filter, projection] = model.find.mock.calls[0];
            expect(filter).toMatchObject({
                organizationId: 'org-A',
                status: 'open',
            });
            expect(filter.$or).toBeUndefined();
            expect(filter.$nor).toHaveLength(1);
            expect(projection.files).toBeUndefined();
            expect(projection.approvalReasonDeliveryFailure).toBe(1);
            expect(results[0].approvalReasonDeliveryFailure).toEqual(failure);
            expect(sort).toHaveBeenCalledWith({ _id: 1 });
            // The unique index bounds each read by the numbers it asks for.
            expect(limit.mock.calls).toEqual([[100], [1], [1]]);
        });

        it('reads one repository at a time, since the cron already runs teams side by side', async () => {
            const pending: Array<() => void> = [];
            const exec = jest.fn(
                () => new Promise<any[]>((r) => pending.push(() => r([]))),
            );
            const chain = {
                sort: () => chain,
                limit: () => chain,
                lean: () => chain,
                maxTimeMS: () => ({ exec }),
            };
            model.find = jest.fn().mockReturnValue(chain);
            const flush = () => new Promise((r) => setImmediate(r));

            const call =
                repo.findPullRequestsWithoutDeliveredSuggestionsForApproval(
                    'org-A',
                    ['repo-a', 'repo-b', 'repo-c'].map((repositoryId) => ({
                        repositoryId,
                        pullRequestNumber: 1,
                    })),
                    'open',
                );
            await flush();
            expect(exec).toHaveBeenCalledTimes(1);
            while (pending.length) {
                pending.shift()!();
                await flush();
            }
            await call;
            expect(exec).toHaveBeenCalledTimes(3);
        });
    });

    describe('addFileToPullRequest', () => {
        it('includes organizationId in the Mongo filter', async () => {
            await repo.addFileToPullRequest(
                42,
                'cal.com',
                {
                    path: 'src/foo.ts',
                    sha: 'abc',
                    filename: 'foo.ts',
                    previousName: '',
                    status: 'added',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                    suggestions: [],
                    added: 1,
                    deleted: 0,
                    changes: 1,
                } as any,
                ORG,
            );

            expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
            const filter = findOneAndUpdate.mock.calls[0][0];
            expect(filter).toMatchObject({
                'number': 42,
                'repository.name': 'cal.com',
                'organizationId': 'org-A',
            });
        });

        it('uses the organizationId from the argument, not a hardcoded value', async () => {
            await repo.addFileToPullRequest(42, 'cal.com', {} as any, {
                organizationId: 'org-B',
                teamId: 'team-1',
            });

            const filter = findOneAndUpdate.mock.calls[0][0];
            expect(filter.organizationId).toBe('org-B');
        });
    });

    describe('addSuggestionToFile', () => {
        it('includes organizationId AND files.id in the Mongo filter', async () => {
            await repo.addSuggestionToFile(
                'file-id-1',
                { suggestionContent: 'x' } as any,
                42,
                'cal.com',
                ORG,
            );

            expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
            const filter = findOneAndUpdate.mock.calls[0][0];
            expect(filter).toMatchObject({
                'number': 42,
                'repository.name': 'cal.com',
                'organizationId': 'org-A',
                'files.id': 'file-id-1',
            });
        });

        it('uses the UUID suggestion generator when no id is provided', async () => {
            const generatedId = '123e4567-e89b-12d3-a456-426614174000';
            const newSuggestionId = jest
                .spyOn(repo, 'newSuggestionId')
                .mockReturnValue(generatedId);

            await repo.addSuggestionToFile(
                'file-id-1',
                { suggestionContent: 'x' } as any,
                42,
                'cal.com',
                ORG,
            );

            const update = findOneAndUpdate.mock.calls[0][1];
            expect(newSuggestionId).toHaveBeenCalledTimes(1);
            expect(update.$push['files.$.suggestions']).toMatchObject({
                id: generatedId,
                suggestionContent: 'x',
            });
        });
    });

    describe('updateFile', () => {
        it('includes organizationId in the Mongo filter (defense in depth on top of files.id)', async () => {
            await repo.updateFile(
                'file-id-1',
                { status: 'modified' } as any,
                ORG,
            );

            expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
            const filter = findOneAndUpdate.mock.calls[0][0];
            expect(filter).toMatchObject({
                'files.id': 'file-id-1',
                'organizationId': 'org-A',
            });
        });
    });

    describe('translateFileBulkOp (updateFile) — storage-level patch clamp', () => {
        function translate(prUuid: string, data: Record<string, unknown>) {
            return (repo as any).translateFileBulkOp(prUuid, 'org-A', {
                kind: 'updateFile',
                fileId: 'file-1',
                data,
            }) as {
                updateOne: {
                    filter: Record<string, unknown>;
                    update: { $set: Record<string, unknown> };
                };
            };
        }

        it('escalates patchTruncated when the storage clamp cuts the patch (a later `false` in the same payload cannot clobber it)', async () => {
            // Overwhelm MAX_PATCH_BYTES_PER_FILE so the storage-level clamp
            // truncates the patch and must mark it truncated. The payload
            // carries an explicit `patchTruncated: false` AFTER `patch` in
            // insertion order; pre-fix the generic `$set[files.$.patchTruncated]`
            // line would overwrite the escalation and the sub-document would
            // claim a capped diff is complete (#1841).
            const huge = 'a'.repeat(MAX_PATCH_BYTES_PER_FILE + 10);
            const doc = translate('pr-uuid-clamp', {
                status: 'modified',
                patch: huge,
                patchTruncated: false,
            });

            const flat = Object.keys(doc.updateOne.update.$set);
            expect(flat).toContain('files.$.patchTruncated');
            expect(doc.updateOne.update.$set['files.$.patchTruncated']).toBe(
                true,
            );
            // The head of the diff, cut to fit the marker in the per-file cap.
            expect(doc.updateOne.update.$set['files.$.patch']).toBe(
                'a'.repeat(
                    MAX_PATCH_BYTES_PER_FILE -
                        Buffer.byteLength(TRUNCATED_DIFF_MARKER, 'utf8'),
                ) + TRUNCATED_DIFF_MARKER,
            );
        });

        it('passes through the payload patchTruncated when the storage clamp does not cut the patch', async () => {
            const small = 'a'.repeat(100);
            const doc = translate('pr-uuid-noclamp', {
                status: 'modified',
                patch: small,
                patchTruncated: false,
            });

            // No clamp fired, so the payload's explicit `false` flows through
            // unchanged — the flag reflects the actual diff completeness.
            expect(doc.updateOne.update.$set['files.$.patchTruncated']).toBe(
                false,
            );
            expect(doc.updateOne.update.$set['files.$.patch']).toBe(small);
        });
    });

    describe('updateSuggestion', () => {
        it('includes organizationId in the Mongo filter (defense in depth on top of suggestions.id)', async () => {
            await repo.updateSuggestion(
                'sugg-id-1',
                { implementationStatus: 'IMPLEMENTED' } as any,
                ORG,
            );

            expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
            const filter = findOneAndUpdate.mock.calls[0][0];
            expect(filter).toMatchObject({
                'files.suggestions.id': 'sugg-id-1',
                'organizationId': 'org-A',
            });
        });
    });

    describe('updateSuggestion without the document back', () => {
        it('projects only the id, so a write costs no PR document', async () => {
            await repo.updateSuggestion(
                'sugg-id-1',
                { implementationStatus: 'implemented' } as any,
                ORG,
                { returnDocument: false },
            );

            const [filter, , options] = findOneAndUpdate.mock.calls[0];
            expect(filter).toMatchObject({
                'files.suggestions.id': 'sugg-id-1',
            });
            expect(options).toMatchObject({ projection: { _id: 1 } });
        });
    });

    describe('updateSuggestion for a known PR', () => {
        const PR_ID = '6650f1c2a1b2c3d4e5f60718';

        it('finds the PR by its _id instead of searching the organization for the suggestion', async () => {
            await repo.updateSuggestion(
                'sugg-id-1',
                { implementationStatus: 'implemented' } as any,
                ORG,
                { pullRequestId: PR_ID, returnDocument: false },
            );

            const [filter] = findOneAndUpdate.mock.calls[0];
            expect(filter).toMatchObject({
                '_id': PR_ID,
                'files.suggestions.id': 'sugg-id-1',
                'organizationId': 'org-A',
            });
        });

        it('keeps the PR _id under a status condition too', async () => {
            await repo.updateSuggestion(
                'sugg-id-1',
                { implementationStatus: 'implemented' } as any,
                ORG,
                {
                    pullRequestId: PR_ID,
                    implementationStatusNotIn: ['implemented'] as any,
                },
            );

            const [filter] = findOneAndUpdate.mock.calls[0];
            expect(filter).toMatchObject({
                _id: PR_ID,
                organizationId: 'org-A',
            });
        });

        it('falls back to the suggestion id when the PR id is not an ObjectId', async () => {
            await repo.updateSuggestion(
                'sugg-id-1',
                { implementationStatus: 'implemented' } as any,
                ORG,
                { pullRequestId: 'legacy-id', returnDocument: false },
            );

            const [filter] = findOneAndUpdate.mock.calls[0];
            expect(filter).not.toHaveProperty('_id');
            expect(filter).toMatchObject({
                'files.suggestions.id': 'sugg-id-1',
                'organizationId': 'org-A',
            });
        });
    });

    describe('updateSuggestion with a status condition', () => {
        it('matches only a suggestion whose stored status is outside the excluded ones, in the query and the array filter', async () => {
            await repo.updateSuggestion(
                'sugg-id-1',
                { implementationStatus: 'implemented' } as any,
                ORG,
                { implementationStatusNotIn: ['implemented'] as any },
            );

            const [filter, update, options] = findOneAndUpdate.mock.calls[0];
            expect(filter).toEqual({
                'organizationId': 'org-A',
                'files.suggestions': {
                    $elemMatch: {
                        id: 'sugg-id-1',
                        implementationStatus: { $nin: ['implemented'] },
                    },
                },
            });
            expect(update).toEqual({
                $set: {
                    'files.$[file].suggestions.$[suggestion].implementationStatus':
                        'implemented',
                },
            });
            expect(options.arrayFilters).toEqual([
                {
                    'file.suggestions': {
                        $elemMatch: {
                            id: 'sugg-id-1',
                            implementationStatus: { $nin: ['implemented'] },
                        },
                    },
                },
                {
                    'suggestion.id': 'sugg-id-1',
                    'suggestion.implementationStatus': {
                        $nin: ['implemented'],
                    },
                },
            ]);
        });
    });

    describe('findFileWithSuggestions', () => {
        it('includes organizationId in the aggregation $match', async () => {
            // aggregate().exec() must resolve to an array
            (exec as jest.Mock).mockResolvedValueOnce([]);

            await repo.findFileWithSuggestions(
                42,
                'cal.com',
                'src/foo.ts',
                ORG,
            );

            expect(aggregate).toHaveBeenCalledTimes(1);
            const pipeline = aggregate.mock.calls[0][0];
            const firstMatch = pipeline[0]?.$match;
            expect(firstMatch).toMatchObject({
                'number': 42,
                'repository.name': 'cal.com',
                'organizationId': 'org-A',
            });
        });
    });

    describe('findSuggestionsByPRAndFilenames (issue #1313 — PrDecisionStore read)', () => {
        it('includes organizationId AND repository.fullName in the FIRST $match (multi-tenant + cross-repo scope)', async () => {
            (exec as jest.Mock).mockResolvedValueOnce([]);

            await repo.findSuggestionsByPRAndFilenames(
                42,
                'kodustech/kodus-ai',
                ['src/foo.ts'],
                'org-A',
                'sent' as any,
            );

            expect(aggregate).toHaveBeenCalledTimes(1);
            const pipeline = aggregate.mock.calls[0][0];
            const firstMatch = pipeline[0]?.$match;
            expect(firstMatch).toMatchObject({
                'number': 42,
                'repository.fullName': 'kodustech/kodus-ai',
                'organizationId': 'org-A',
            });
        });

        it('filters files by the given filenames via $in (never returns suggestions from unrelated files)', async () => {
            (exec as jest.Mock).mockResolvedValueOnce([]);

            await repo.findSuggestionsByPRAndFilenames(
                42,
                'kodustech/kodus-ai',
                ['src/a.ts', 'src/b.ts'],
                'org-A',
                'sent' as any,
            );

            const pipeline = aggregate.mock.calls[0][0];
            const fileMatch = pipeline.find(
                (stage: any) => stage.$match?.['files.path'],
            )?.$match;
            expect(fileMatch).toEqual({
                'files.path': { $in: ['src/a.ts', 'src/b.ts'] },
            });
        });

        it('scopes to the given deliveryStatus (never returns unsent/failed suggestions)', async () => {
            (exec as jest.Mock).mockResolvedValueOnce([]);

            await repo.findSuggestionsByPRAndFilenames(
                42,
                'kodustech/kodus-ai',
                ['src/a.ts'],
                'org-A',
                'sent' as any,
            );

            const pipeline = aggregate.mock.calls[0][0];
            const capStage = pipeline.find(
                (stage: any) => stage.$addFields?.['files.suggestions'],
            )?.$addFields['files.suggestions'];
            const filterCond = capStage.$slice[0].$sortArray.input.$filter.cond;
            expect(filterCond).toEqual({
                $eq: ['$$suggestion.deliveryStatus', 'sent'],
            });
        });

        // Perf hardening (Kody PR #1895 review): files.suggestions accumulates
        // one entry per review round, so this caps per file BEFORE $unwind
        // instead of fetching a long-lived PR's whole suggestion history and
        // discarding most of it in JS (BuildPreviousReviewDecisionsUseCase's
        // own cap). Filter-then-sort-then-slice, in that order, so an
        // unrelated never-sent suggestion can never push a real SENT one out
        // of the kept window.
        it('caps files.suggestions to the most recent 5 PER FILE before unwinding, filtering deliveryStatus before the sort/slice', async () => {
            (exec as jest.Mock).mockResolvedValueOnce([]);

            await repo.findSuggestionsByPRAndFilenames(
                42,
                'kodustech/kodus-ai',
                ['src/a.ts'],
                'org-A',
                'sent' as any,
            );

            const pipeline = aggregate.mock.calls[0][0];
            const addFieldsIndex = pipeline.findIndex(
                (stage: any) => stage.$addFields?.['files.suggestions'],
            );
            const unwindSuggestionsIndex = pipeline.findIndex(
                (stage: any) => stage.$unwind === '$files.suggestions',
            );
            expect(addFieldsIndex).toBeGreaterThanOrEqual(0);
            expect(addFieldsIndex).toBeLessThan(unwindSuggestionsIndex);

            const capStage =
                pipeline[addFieldsIndex].$addFields['files.suggestions'];
            expect(capStage.$slice[1]).toBe(5);
            expect(capStage.$slice[0].$sortArray.sortBy).toEqual({
                createdAt: -1,
            });
            // Filter (deliveryStatus) must be the innermost step — applied
            // BEFORE sortArray/slice, not after. $ifNull guards a file
            // pushed without a `suggestions` key at all (addFileToPullRequest
            // $push'es whatever IFile it's given).
            expect(capStage.$slice[0].$sortArray.input.$filter.input).toEqual({
                $ifNull: ['$files.suggestions', []],
            });
        });

        it('short-circuits without querying Mongo when filenames is empty', async () => {
            const result = await repo.findSuggestionsByPRAndFilenames(
                42,
                'kodustech/kodus-ai',
                [],
                'org-A',
                'sent' as any,
            );

            expect(result).toEqual([]);
            expect(aggregate).not.toHaveBeenCalled();
        });
    });

    describe('findSuggestionsOnPR (PrDecisionStore read, whole PR)', () => {
        const run = async () => {
            (exec as jest.Mock).mockResolvedValueOnce([]);
            await repo.findSuggestionsOnPR(
                42,
                'kodustech/kodus-ai',
                'org-A',
                'sent' as any,
                40,
            );
            return aggregate.mock.calls[0][0];
        };

        it('includes organizationId AND repository.fullName in the FIRST $match (multi-tenant + cross-repo scope)', async () => {
            const pipeline = await run();
            expect(pipeline[0]?.$match).toEqual({
                'number': 42,
                'repository.fullName': 'kodustech/kodus-ai',
                'organizationId': 'org-A',
            });
        });

        it('reads every file of the PR (no file filter), only the given deliveryStatus', async () => {
            const pipeline = await run();
            expect(
                pipeline.some((stage: any) => stage.$match?.['files.path']),
            ).toBe(false);
            expect(pipeline).toContainEqual({
                $match: { 'files.suggestions.deliveryStatus': 'sent' },
            });
        });

        it('keeps the most recent `limit` — sorted newest first, then limited, inside the query', async () => {
            const pipeline = await run();
            const sort = pipeline.findIndex((stage: any) => stage.$sort);
            const limit = pipeline.findIndex((stage: any) => stage.$limit);
            expect(pipeline[sort]).toEqual({ $sort: { createdAt: -1 } });
            expect(pipeline[limit]).toEqual({ $limit: 40 });
            expect(limit).toBe(sort + 1);
        });
    });

    describe('findPrLevelSuggestionsByPR (issue #1313 Fase 1b — PR-level PrDecisionStore read)', () => {
        it('keeps the most recent `limit` PR-level suggestions when given one (default 5)', async () => {
            (exec as jest.Mock).mockResolvedValue([]);
            await repo.findPrLevelSuggestionsByPR(
                42,
                'kodustech/kodus-ai',
                'org-A',
                'sent' as any,
                40,
            );
            await repo.findPrLevelSuggestionsByPR(
                42,
                'kodustech/kodus-ai',
                'org-A',
                'sent' as any,
            );
            const sliceOf = (call: number) =>
                JSON.stringify(aggregate.mock.calls[call][0]).match(
                    /"\$slice":\[.*?,(\d+)\]/,
                )?.[1];
            expect(sliceOf(0)).toBe('40');
            expect(sliceOf(1)).toBe('5');
        });

        it('includes organizationId AND repository.fullName in the FIRST $match (multi-tenant + cross-repo scope)', async () => {
            (exec as jest.Mock).mockResolvedValueOnce([]);

            await repo.findPrLevelSuggestionsByPR(
                42,
                'kodustech/kodus-ai',
                'org-A',
                'sent' as any,
            );

            expect(aggregate).toHaveBeenCalledTimes(1);
            const pipeline = aggregate.mock.calls[0][0];
            const firstMatch = pipeline[0]?.$match;
            expect(firstMatch).toMatchObject({
                'number': 42,
                'repository.fullName': 'kodustech/kodus-ai',
                'organizationId': 'org-A',
            });
        });

        it('unwinds prLevelSuggestions (NOT files.suggestions — a separate top-level array)', async () => {
            (exec as jest.Mock).mockResolvedValueOnce([]);

            await repo.findPrLevelSuggestionsByPR(
                42,
                'kodustech/kodus-ai',
                'org-A',
                'sent' as any,
            );

            const pipeline = aggregate.mock.calls[0][0];
            expect(
                pipeline.some((s: any) => s.$unwind === '$prLevelSuggestions'),
            ).toBe(true);
            expect(pipeline.some((s: any) => s.$unwind === '$files')).toBe(
                false,
            );
        });

        it('scopes to the given deliveryStatus (never returns unsent/failed suggestions)', async () => {
            (exec as jest.Mock).mockResolvedValueOnce([]);

            await repo.findPrLevelSuggestionsByPR(
                42,
                'kodustech/kodus-ai',
                'org-A',
                'sent' as any,
            );

            const pipeline = aggregate.mock.calls[0][0];
            const capStage = pipeline.find(
                (stage: any) => stage.$addFields?.prLevelSuggestions,
            )?.$addFields.prLevelSuggestions;
            const filterCond = capStage.$slice[0].$sortArray.input.$filter.cond;
            expect(filterCond).toEqual({
                $eq: ['$$suggestion.deliveryStatus', 'sent'],
            });
        });

        it('caps prLevelSuggestions to the most recent 5 before unwinding (same growth risk as files.suggestions)', async () => {
            (exec as jest.Mock).mockResolvedValueOnce([]);

            await repo.findPrLevelSuggestionsByPR(
                42,
                'kodustech/kodus-ai',
                'org-A',
                'sent' as any,
            );

            const pipeline = aggregate.mock.calls[0][0];
            const addFieldsIndex = pipeline.findIndex(
                (stage: any) => stage.$addFields?.prLevelSuggestions,
            );
            const unwindIndex = pipeline.findIndex(
                (stage: any) => stage.$unwind === '$prLevelSuggestions',
            );
            expect(addFieldsIndex).toBeGreaterThanOrEqual(0);
            expect(addFieldsIndex).toBeLessThan(unwindIndex);

            const capStage =
                pipeline[addFieldsIndex].$addFields.prLevelSuggestions;
            expect(capStage.$slice[1]).toBe(5);
            expect(capStage.$slice[0].$sortArray.sortBy).toEqual({
                createdAt: -1,
            });
        });
    });

    describe('regression — distinct orgs, same PR# + repo name', () => {
        // Simulates what happened in production: 8 different orgs running
        // benchmarks against the same forked repos (cal.com, sentry, ...).
        // findOneAndUpdate is supposed to scope to one org per call; the
        // test asserts each call carries its own organizationId so two
        // concurrent calls cannot collide on the same document.
        it('two calls with the same PR# and repo name but different orgs send different filters', async () => {
            await repo.addFileToPullRequest(
                5,
                'cal.com',
                { path: 'a.ts' } as any,
                { organizationId: 'org-A', teamId: 't' },
            );
            await repo.addFileToPullRequest(
                5,
                'cal.com',
                { path: 'b.ts' } as any,
                { organizationId: 'org-B', teamId: 't' },
            );

            expect(findOneAndUpdate).toHaveBeenCalledTimes(2);
            expect(findOneAndUpdate.mock.calls[0][0].organizationId).toBe(
                'org-A',
            );
            expect(findOneAndUpdate.mock.calls[1][0].organizationId).toBe(
                'org-B',
            );
        });
    });

    describe('sub-document id formats (#1846)', () => {
        let model: any;
        let repo: PullRequestsRepository;

        beforeEach(() => {
            model = {
                findOneAndUpdate: jest.fn().mockReturnValue({ exec }),
                aggregate: jest.fn().mockReturnValue({ exec }),
            };
            repo = new PullRequestsRepository(model as any);
        });

        it('keeps file ids ObjectId-shaped', () => {
            expect(repo.newSubDocumentId()).toMatch(/^[0-9a-fA-F]{24}$/);
        });

        it('generates UUID-shaped suggestion ids the fine-tuning ingest accepts', () => {
            expect(repo.newSuggestionId()).toMatch(
                /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
            );
        });
    });

    // Each write of a suggestion rewrites the whole PR document, so one that
    // changes nothing must not be sent.
    describe('updateSuggestion without a change', () => {
        let findOne: jest.Mock;
        let lean: jest.Mock;
        beforeEach(() => {
            lean = jest.fn().mockReturnValue({
                exec: async () => ({
                    _id: 'pr-1',
                    files: [{ suggestions: [{ id: 's-1' }] }],
                }),
            });
            findOne = jest.fn().mockReturnValue({ lean });
            model.findOne = findOne;
        });

        it('reads instead of writing when the only addition is empty', async () => {
            const found = await repo.updateSuggestion('s-1', {}, ORG, {
                addToSet: { 'implementationCheck.implementedLocations': [] },
                projection: ['files.suggestions.id'],
            });

            expect(findOneAndUpdate).not.toHaveBeenCalled();
            expect(findOne).toHaveBeenCalledTimes(1);
            expect(findOne).toHaveBeenCalledWith(
                {
                    'files.suggestions': { $elemMatch: { id: 's-1' } },
                    'organizationId': ORG.organizationId,
                },
                { 'files.suggestions.id': 1 },
            );
            expect(lean).toHaveBeenCalledTimes(1);
            expect(found?.uuid).toBe('pr-1');
            expect(found?.files).toEqual([{ suggestions: [{ id: 's-1' }] }]);
        });

        it('drops an empty addition from a write that changes something', async () => {
            await repo.updateSuggestion(
                's-1',
                { 'implementationCheck.checkedAt': 'now' } as any,
                ORG,
                {
                    addToSet: {
                        'implementationCheck.implementedLocations': [],
                    },
                },
            );

            expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
            const [, update] = findOneAndUpdate.mock.calls[0];
            expect(update.$addToSet).toBeUndefined();
            expect(update.$set).toEqual({
                'files.$[file].suggestions.$[suggestion].implementationCheck.checkedAt':
                    'now',
            });
        });
    });

    describe('updateSuggestionsOfPullRequest', () => {
        const PR_ID = '64b7f0c2a1b2c3d4e5f60718';

        it('changes K suggestions with one update', async () => {
            const writes = Array.from({ length: 3 }, (_, i) => ({
                id: `s-${i}`,
                set: { implementationCheck: { outcome: 'decided' } },
            }));

            await repo.updateSuggestionsOfPullRequest(writes, ORG, {
                pullRequestId: PR_ID,
            });

            expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
            const [filter, update, options] = findOneAndUpdate.mock.calls[0];
            expect(filter).toEqual({
                '_id': PR_ID,
                'files.suggestions.id': { $in: ['s-0', 's-1', 's-2'] },
                'organizationId': ORG.organizationId,
            });
            expect(update.$set).toEqual({
                'files.$[file].suggestions.$[s0].implementationCheck': {
                    outcome: 'decided',
                },
                'files.$[file].suggestions.$[s1].implementationCheck': {
                    outcome: 'decided',
                },
                'files.$[file].suggestions.$[s2].implementationCheck': {
                    outcome: 'decided',
                },
            });
            expect(options.arrayFilters).toEqual([
                { 'file.suggestions.id': { $in: ['s-0', 's-1', 's-2'] } },
                { 's0.id': 's-0' },
                { 's1.id': 's-1' },
                { 's2.id': 's-2' },
            ]);
            expect(options.projection).toEqual({ _id: 1 });
            // The caller reads what a raise wrote from the document returned.
            expect(options.returnDocument).toBe('after');
        });

        it('guards a raise on its own identifier, apart from the record', async () => {
            await repo.updateSuggestionsOfPullRequest(
                [
                    {
                        id: 's-1',
                        set: { 'implementationCheck.outcome': 'decided' },
                        unset: ['implementationCheck.reason'],
                        raise: {
                            status: 'implemented' as any,
                            notIn: ['implemented' as any],
                            updatedAt: 't',
                        },
                    },
                ],
                ORG,
                { pullRequestId: PR_ID },
            );

            const [, update, options] = findOneAndUpdate.mock.calls[0];
            expect(update.$set).toEqual({
                'files.$[file].suggestions.$[s0].implementationCheck.outcome':
                    'decided',
                'files.$[file].suggestions.$[r0].implementationStatus':
                    'implemented',
                'files.$[file].suggestions.$[r0].updatedAt': 't',
            });
            expect(update.$unset).toEqual({
                'files.$[file].suggestions.$[s0].implementationCheck.reason':
                    '',
            });
            expect(options.arrayFilters).toContainEqual({
                'r0.id': 's-1',
                'r0.implementationStatus': { $nin: ['implemented'] },
            });
        });

        it('reads instead of writing when every addition is empty', async () => {
            const lean = jest.fn().mockReturnValue({
                exec: async () => ({
                    _id: PR_ID,
                    files: [{ suggestions: [{ id: 's-1' }] }],
                }),
            });
            const findOne = jest.fn().mockReturnValue({ lean });
            model.findOne = findOne;

            const found = await repo.updateSuggestionsOfPullRequest(
                [
                    {
                        id: 's-1',
                        addToSet: {
                            'implementationCheck.implementedLocations': [],
                        },
                    },
                ],
                ORG,
                {
                    pullRequestId: PR_ID,
                    projection: ['files.suggestions.id'],
                },
            );

            expect(findOneAndUpdate).not.toHaveBeenCalled();
            expect(findOne).toHaveBeenCalledTimes(1);
            expect(findOne).toHaveBeenCalledWith(
                {
                    '_id': PR_ID,
                    'files.suggestions.id': { $in: ['s-1'] },
                    'organizationId': ORG.organizationId,
                },
                { 'files.suggestions.id': 1 },
            );
            expect(lean).toHaveBeenCalledTimes(1);
            expect(found?.uuid).toBe(PR_ID);
            expect(found?.files).toEqual([{ suggestions: [{ id: 's-1' }] }]);
        });

        it('writes a record only while its stored locations are the ones it was decided from', async () => {
            await repo.updateSuggestionsOfPullRequest(
                [
                    {
                        id: 's-1',
                        locationsSize: 2,
                        set: { 'implementationCheck.outcome': 'decided' },
                    },
                    {
                        id: 's-2',
                        locationsSize: 0,
                        set: { 'implementationCheck.outcome': 'decided' },
                    },
                    {
                        id: 's-3',
                        set: { 'implementationCheck.outcome': 'decided' },
                    },
                ],
                ORG,
                { pullRequestId: PR_ID },
            );

            const [, , options] = findOneAndUpdate.mock.calls[0];
            expect(options.arrayFilters).toEqual([
                { 'file.suggestions.id': { $in: ['s-1', 's-2', 's-3'] } },
                {
                    's0.id': 's-1',
                    's0.implementationCheck.implementedLocations': {
                        $size: 2,
                    },
                },
                {
                    's1.id': 's-2',
                    '$or': [
                        {
                            's1.implementationCheck.implementedLocations': {
                                $size: 0,
                            },
                        },
                        {
                            's1.implementationCheck.implementedLocations': {
                                $exists: false,
                            },
                        },
                    ],
                },
                { 's2.id': 's-3' },
            ]);
        });
    });

    describe('updateSuggestion guarded on the state it was decided from', () => {
        const PR_ID = '64b7f0c2a1b2c3d4e5f60718';
        const LOCS = 'implementationCheck.implementedLocations';

        it('matches the suggestion only while it stores as many locations, with the status guard', async () => {
            await repo.updateSuggestion(
                's-1',
                { 'implementationCheck.outcome': 'decided' } as any,
                ORG,
                {
                    pullRequestId: PR_ID,
                    implementationStatusNotIn: ['implemented' as any],
                    implementedLocationsSize: 2,
                },
            );

            const [filter, , options] = findOneAndUpdate.mock.calls[0];
            expect(filter).toEqual({
                '_id': PR_ID,
                'organizationId': ORG.organizationId,
                'files.suggestions': {
                    $elemMatch: {
                        id: 's-1',
                        implementationStatus: { $nin: ['implemented'] },
                        [LOCS]: { $size: 2 },
                    },
                },
            });
            expect(options.arrayFilters).toEqual([
                {
                    'file.suggestions': {
                        $elemMatch: {
                            id: 's-1',
                            implementationStatus: { $nin: ['implemented'] },
                            [LOCS]: { $size: 2 },
                        },
                    },
                },
                {
                    'suggestion.id': 's-1',
                    'suggestion.implementationStatus': {
                        $nin: ['implemented'],
                    },
                    [`suggestion.${LOCS}`]: { $size: 2 },
                },
            ]);
        });

        it('matches none stored for a size of 0', async () => {
            await repo.updateSuggestion(
                's-1',
                { 'implementationCheck.outcome': 'decided' } as any,
                ORG,
                { pullRequestId: PR_ID, implementedLocationsSize: 0 },
            );

            const [filter, , options] = findOneAndUpdate.mock.calls[0];
            const noneStored = (prefix: string) => ({
                $or: [
                    { [`${prefix}${LOCS}`]: { $size: 0 } },
                    { [`${prefix}${LOCS}`]: { $exists: false } },
                ],
            });
            expect(filter['files.suggestions']).toEqual({
                $elemMatch: { id: 's-1', ...noneStored('') },
            });
            expect(options.arrayFilters[1]).toEqual({
                'suggestion.id': 's-1',
                ...noneStored('suggestion.'),
            });
        });

        it('replaces a record only while it is still null', async () => {
            await repo.updateSuggestion(
                's-1',
                { implementationCheck: { outcome: 'unmeasured' } } as any,
                ORG,
                { pullRequestId: PR_ID, implementationCheckIsNull: true },
            );

            const [filter, , options] = findOneAndUpdate.mock.calls[0];
            expect(filter['files.suggestions']).toEqual({
                $elemMatch: { id: 's-1', implementationCheck: null },
            });
            expect(options.arrayFilters[1]).toEqual({
                'suggestion.id': 's-1',
                'suggestion.implementationCheck': null,
            });
        });
    });
});
