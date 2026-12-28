import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ListPastReviewersUseCase } from './list-past-reviewers.use-case';

jest.mock('@libs/common/utils/transforms/date', () => ({
    generateDateFilter: () => ({
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2020-04-01T00:00:00.000Z',
    }),
}));

function build(opts: {
    members?: any[];
    repos?: any[];
    prsByRepo?: Record<string, any[] | Error>;
    cached?: any[];
    /** The connection that lists the repository in the named workspace. */
    repositoryConnection?: string;
}) {
    const codeManagementService = {
        connectionIdFor: jest
            .fn()
            .mockResolvedValue(opts.repositoryConnection ?? 'gh-a'),
        getListMembers: jest.fn().mockResolvedValue(opts.members ?? []),
        getRepositories: jest.fn().mockResolvedValue(opts.repos ?? []),
        getPullRequestsByRepository: jest.fn((params: any) => {
            const val = (opts.prsByRepo ?? {})[params.repository.id];
            if (val instanceof Error) return Promise.reject(val);
            return Promise.resolve(val ?? []);
        }),
    } as any;
    const cacheService = {
        getFromCache: jest.fn().mockResolvedValue(opts.cached ?? null),
        addToCache: jest.fn().mockResolvedValue(undefined),
    } as any;
    const request = { user: { organization: { uuid: 'org-1' } } } as any;

    return {
        useCase: new ListPastReviewersUseCase(
            codeManagementService,
            cacheService,
            request,
        ),
        codeManagementService,
        cacheService,
    };
}

const author = (id: any, name?: string) => ({ user: { id, name } });

describe('ListPastReviewersUseCase', () => {
    it("lists the members of the repository's own connection", async () => {
        const { useCase, codeManagementService } = build({
            repos: [{ id: 'r1', name: 'api' }],
        });

        await useCase.execute({ teamId: 't1', repositoryId: 'r1' });

        expect(codeManagementService.connectionIdFor).toHaveBeenCalledWith(
            { organizationId: 'org-1', teamId: 't1' },
            { id: 'r1' },
        );
        expect(codeManagementService.getListMembers).toHaveBeenCalledWith({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 't1',
                integrationId: 'gh-a',
            },
        });
    });

    it('refuses a member whose granted connections do not hold the repository in that workspace', async () => {
        const { useCase, codeManagementService } = build({
            repositoryConnection: 'gl-c',
        });

        await expect(
            useCase.execute({
                teamId: 'w2',
                repositoryId: 'r1',
                readableConnectionIds: new Set(['gh-a']),
            }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(codeManagementService.getListMembers).not.toHaveBeenCalled();
    });

    it('answers not found for a named repository whose connection cannot be resolved, instead of reading the whole workspace', async () => {
        const { useCase, codeManagementService } = build({});
        codeManagementService.connectionIdFor.mockResolvedValue(undefined);

        await expect(
            useCase.execute({ teamId: 't1', repositoryId: 'r-unknown' }),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(codeManagementService.getListMembers).not.toHaveBeenCalled();
    });

    it("answers the reviewers of the repository's current connection after it moves, not the cached ones of the previous", async () => {
        // A cache that keeps what it is given, by key.
        const cache = new Map<string, unknown>();
        const { useCase, codeManagementService, cacheService } = build({
            repos: [{ id: 'r1', name: 'api' }],
            repositoryConnection: 'gh-a',
            members: [{ id: 'gh-1', name: 'Ana' }],
        });
        cacheService.getFromCache.mockImplementation(async (key: string) =>
            cache.has(key) ? cache.get(key) : null,
        );
        cacheService.addToCache.mockImplementation(
            async (key: string, value: unknown) => {
                cache.set(key, value);
            },
        );

        const before = await useCase.execute({
            teamId: 't1',
            repositoryId: 'r1',
        });
        codeManagementService.connectionIdFor.mockResolvedValue('gl-b');
        codeManagementService.getListMembers.mockResolvedValue([
            { id: 'gl-7', name: 'Bruno' },
        ]);
        const after = await useCase.execute({
            teamId: 't1',
            repositoryId: 'r1',
        });

        expect(before.map(({ id }) => id)).toEqual(['gh-1']);
        expect(after.map(({ id }) => id)).toEqual(['gl-7']);
    });

    it("keys the cached list by the repository's connection", async () => {
        const { useCase, cacheService } = build({
            repos: [{ id: 'r1', name: 'api' }],
            repositoryConnection: 'gl-b',
        });

        await useCase.execute({ teamId: 't1', repositoryId: 'r1' });

        expect(cacheService.getFromCache).toHaveBeenCalledWith(
            'past_reviewers_org-1_t1_gl-b_r1_3',
        );
    });

    it('refuses a member granted some connections who names no repository of a connection', async () => {
        const { useCase, codeManagementService } = build({});
        codeManagementService.connectionIdFor.mockResolvedValue(undefined);

        for (const repositoryId of [undefined, 'global']) {
            await expect(
                useCase.execute({
                    teamId: 't1',
                    repositoryId,
                    readableConnectionIds: new Set(['gh-a']),
                }),
            ).rejects.toBeInstanceOf(ForbiddenException);
        }
        expect(codeManagementService.getListMembers).not.toHaveBeenCalled();
    });

    it('unions current members with PR authors, deduped by id and sorted by name', async () => {
        const { useCase } = build({
            members: [
                { id: 1, name: 'Alice' },
                { id: 2, name: 'Bob' },
            ],
            repos: [{ id: 'r1', name: 'repo-1' }],
            prsByRepo: {
                // Bob (2) also authored PRs (dup) + Carol (3), a departed dev
                // not in the current members list.
                r1: [author(2, 'Bob'), author(3, 'Carol'), author(2, 'Bob')],
            },
        });

        const result = await useCase.execute({
            teamId: 'team-1',
            repositoryId: 'r1',
        });

        expect(result).toEqual([
            { id: '1', name: 'Alice' },
            { id: '2', name: 'Bob' },
            { id: '3', name: 'Carol' },
        ]);
    });

    it('scopes PR-author lookup to the requested repo only', async () => {
        const { useCase, codeManagementService } = build({
            members: [],
            repos: [
                { id: 'r1', name: 'repo-1' },
                { id: 'r2', name: 'repo-2' },
            ],
            prsByRepo: { r1: [author(9, 'Nine')], r2: [author(10, 'Ten')] },
        });

        const result = await useCase.execute({
            teamId: 'team-1',
            repositoryId: 'r2',
        });

        expect(
            codeManagementService.getPullRequestsByRepository,
        ).toHaveBeenCalledTimes(1);
        expect(result).toEqual([{ id: '10', name: 'Ten' }]);
    });

    it('passes the project the provider listed with each repository to the PR lookup', async () => {
        const project = { id: 'project-9', name: 'Platform' };
        const { useCase, codeManagementService } = build({
            repos: [{ id: 'r1', name: 'repo-1', project }],
            prsByRepo: { r1: [author(3, 'Carol')] },
        });

        await useCase.execute({ teamId: 'team-1' });

        expect(
            codeManagementService.getPullRequestsByRepository,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                repository: { id: 'r1', name: 'repo-1', project },
            }),
        );
    });

    it('still returns PR authors when the members call fails', async () => {
        const { useCase, codeManagementService } = build({
            repos: [{ id: 'r1', name: 'repo-1' }],
            prsByRepo: { r1: [author(3, 'Carol')] },
        });
        codeManagementService.getListMembers.mockRejectedValue(
            new Error('members down'),
        );

        const result = await useCase.execute({
            teamId: 'team-1',
            repositoryId: 'r1',
        });

        expect(result).toEqual([{ id: '3', name: 'Carol' }]);
    });

    it('tolerates a per-repo PR fetch failure without dropping the others', async () => {
        const { useCase } = build({
            members: [],
            repos: [
                { id: 'r1', name: 'repo-1' },
                { id: 'r2', name: 'repo-2' },
            ],
            prsByRepo: {
                r1: new Error('rate limited'),
                r2: [author(10, 'Ten')],
            },
        });

        const result = await useCase.execute({ teamId: 'team-1' });

        expect(result).toEqual([{ id: '10', name: 'Ten' }]);
    });

    it('falls back to the id as the display name when none is provided', async () => {
        const { useCase } = build({
            members: [{ id: 7 }],
            repos: [],
        });

        const result = await useCase.execute({ teamId: 'team-1' });

        expect(result).toEqual([{ id: '7', name: '7' }]);
    });

    it('returns the cached list without recomputing', async () => {
        const { useCase, codeManagementService } = build({
            cached: [{ id: '1', name: 'Alice' }],
        });

        const result = await useCase.execute({ teamId: 'team-1' });

        expect(result).toEqual([{ id: '1', name: 'Alice' }]);
        expect(codeManagementService.getListMembers).not.toHaveBeenCalled();
    });

    it('serves an empty cached list as a hit (no recompute)', async () => {
        const { useCase, codeManagementService } = build({ cached: [] });

        const result = await useCase.execute({ teamId: 'team-1' });

        expect(result).toEqual([]);
        expect(codeManagementService.getListMembers).not.toHaveBeenCalled();
    });

    it('caches an empty result so an empty team is not recomputed', async () => {
        const { useCase, cacheService } = build({ members: [], repos: [] });

        const result = await useCase.execute({ teamId: 'team-1' });

        expect(result).toEqual([]);
        expect(cacheService.addToCache).toHaveBeenCalledWith(
            expect.any(String),
            [],
            expect.any(Number),
        );
    });

    it('still caches a non-empty result despite a partial provider error', async () => {
        const { useCase, cacheService, codeManagementService } = build({
            repos: [{ id: 'r1', name: 'repo-1' }],
            prsByRepo: { r1: [author(3, 'Carol')] },
        });
        codeManagementService.getListMembers.mockRejectedValue(
            new Error('members down'),
        );

        const result = await useCase.execute({ teamId: 'team-1' });

        // A useful partial (PR authors) is worth caching even though the
        // members call failed.
        expect(result).toEqual([{ id: '3', name: 'Carol' }]);
        expect(cacheService.addToCache).toHaveBeenCalled();
    });

    it('does not cache an EMPTY result when the members call errors', async () => {
        const { useCase, cacheService, codeManagementService } = build({
            repos: [],
        });
        codeManagementService.getListMembers.mockRejectedValue(
            new Error('members down'),
        );

        const result = await useCase.execute({ teamId: 'team-1' });

        expect(result).toEqual([]);
        expect(cacheService.addToCache).not.toHaveBeenCalled();
    });

    it('does not cache an EMPTY result when a per-repo PR fetch fails', async () => {
        const { useCase, cacheService } = build({
            members: [],
            repos: [{ id: 'r1', name: 'repo-1' }],
            prsByRepo: { r1: new Error('rate limited') },
        });

        const result = await useCase.execute({ teamId: 'team-1' });

        expect(result).toEqual([]);
        expect(cacheService.addToCache).not.toHaveBeenCalled();
    });

    it('normalizes months: clamps out-of-range and defaults non-finite to 3', async () => {
        const { useCase, cacheService } = build({
            members: [{ id: 1, name: 'Alice' }],
            repos: [],
        });

        await useCase.execute({ teamId: 'team-1', months: 99999 });
        await useCase.execute({ teamId: 'team-1', months: NaN });

        // The clamped/defaulted value ends the cache key (`..._<months>`).
        const cacheKeys = (cacheService.addToCache as jest.Mock).mock.calls.map(
            (c) => c[0] as string,
        );
        expect(cacheKeys.some((k) => k.endsWith('_12'))).toBe(true); // 99999 → 12
        expect(cacheKeys.some((k) => k.endsWith('_3'))).toBe(true); // NaN → 3
    });
});
