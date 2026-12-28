import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { PullRequestsService } from './pullRequests.service';
import type { SaveDataStructureOptions } from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';

/**
 * Regression test for issue #1045 / Bug C — race condition recovery.
 *
 * Two webhooks arriving inside the same second (`pullrequest.created`
 * + `pullrequest.updated`) both call `handleInitialPullRequest`. The
 * first wins the unique index `(number, repository.id, organizationId)`;
 * the second's `pullRequestsRepository.create` throws E11000.
 *
 * The catch block recovers by looking up the existing PR. Before the
 * fix it called `findByNumberAndRepositoryName` (`repository.name` is
 * mutable; Azure DevOps re-cases the name during repo lifecycle
 * events). When that lookup missed, the catch fell through, the error
 * was re-thrown, the review pipeline died, and the customer saw the
 * "👀 + nothing else" symptom from the bug report.
 *
 * The fix calls `findByNumberAndRepositoryId` — `repository.id` is the
 * exact column the unique index already enforced, so the lookup can
 * never miss for a real race.
 */
describe('PullRequestsService.handleInitialPullRequest — E11000 race recovery (issue #1045)', () => {
    let service: PullRequestsService;
    let pullRequestsRepository: {
        create: jest.Mock;
        findByNumberAndRepositoryId: jest.Mock;
        findByNumberAndRepositoryName: jest.Mock;
        updateIfLifecycleUnchanged: jest.Mock;
        findLifecycle: jest.Mock;
    };
    let codeManagement: any;

    const stubRepository = {
        id: 'repo-uuid-stable',
        name: 'kodus-app',
    };
    const stubOrg = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };

    const fakeStructure = {
        // Just enough of the IPullRequests shape for `create()` to
        // accept it. The repository is mocked, so no schema validation
        // actually runs against this object.
        number: 42,
        repository: stubRepository,
        organizationId: stubOrg.organizationId,
        files: [],
    };

    const fakeExistingPR: any = {
        uuid: 'existing-pr-uuid',
        number: 42,
        repository: stubRepository,
        organizationId: stubOrg.organizationId,
    };

    beforeEach(() => {
        pullRequestsRepository = {
            create: jest.fn(),
            findByNumberAndRepositoryId: jest.fn(),
            findByNumberAndRepositoryName: jest.fn(),
            updateIfLifecycleUnchanged: jest.fn(),
            findLifecycle: jest.fn(),
        };
        codeManagement = {};

        service = new PullRequestsService(
            pullRequestsRepository as any,
            codeManagement,
        );

        // Stub the two private helpers `handleInitialPullRequest` runs
        // before reaching `create()` — we don't care what they do for
        // this regression, only that they don't error out.
        jest.spyOn(
            service as any,
            'initializeCodeReviewStructure',
        ).mockResolvedValue({ ...fakeStructure });
        jest.spyOn(service as any, 'addFilesToStructure').mockImplementation(
            async (s: any) => s,
        );
    });

    function makeE11000(): Error {
        const err: any = new Error(
            'E11000 duplicate key error collection: kodus.pullRequests index: number_1_repository.id_1_organizationId_1',
        );
        err.code = 11000;
        return err;
    }

    function makeMongoServerError(): Error {
        const err: any = new Error('Generic Mongo error');
        err.name = 'MongoServerError';
        return err;
    }

    function callHandleInitial(): Promise<any> {
        // `handleInitialPullRequest` is private — invoke via cast so we
        // exercise the catch block directly without spinning up the
        // full pipeline.
        return (service as any).handleInitialPullRequest(
            { number: 42 },
            stubRepository,
            [],
            [],
            [],
            PlatformType.AZURE_REPOS,
            stubOrg,
        );
    }

    it('returns the existing PR when E11000 fires and findByNumberAndRepositoryId resolves', async () => {
        pullRequestsRepository.create.mockRejectedValue(makeE11000());
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
            fakeExistingPR,
        );

        const result = await callHandleInitial();

        expect(result).toBe(fakeExistingPR);
        expect(
            pullRequestsRepository.findByNumberAndRepositoryId,
        ).toHaveBeenCalledWith(42, stubRepository.id, stubOrg);
    });

    it('also recovers when the error has `name === "MongoServerError"` (no `code` field)', async () => {
        pullRequestsRepository.create.mockRejectedValue(makeMongoServerError());
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
            fakeExistingPR,
        );

        const result = await callHandleInitial();

        expect(result).toBe(fakeExistingPR);
    });

    it('stores a pull request over the document limit without its diffs, and one under it with them', async () => {
        const created: any = { uuid: 'created-uuid' };
        pullRequestsRepository.create.mockResolvedValue(created);
        const withPatches = (bigPatch: string) =>
            jest
                .spyOn(service as any, 'addFilesToStructure')
                .mockImplementation(async (s: any) => ({
                    ...s,
                    files: [
                        { id: 'f1', path: 'a.ts', patch: bigPatch, patchTruncated: false },
                        { id: 'f2', path: 'b.ts', patch: '@@ b', patchTruncated: true },
                    ],
                }));

        withPatches('+'.repeat(16 * 1024 * 1024));
        await expect(callHandleInitial()).resolves.toBe(created);
        expect(pullRequestsRepository.create.mock.calls[0][0].files).toEqual([
            { id: 'f1', path: 'a.ts' },
            { id: 'f2', path: 'b.ts' },
        ]);

        withPatches('@@ a');
        await callHandleInitial();
        expect(pullRequestsRepository.create.mock.calls[1][0].files).toEqual([
            { id: 'f1', path: 'a.ts', patch: '@@ a', patchTruncated: false },
            { id: 'f2', path: 'b.ts', patch: '@@ b', patchTruncated: true },
        ]);
        expect(pullRequestsRepository.create).toHaveBeenCalledTimes(2);
    });

    it('looks up by repository.id (NOT repository.name) — the column matching the unique index (anti-regression for #1045/2)', async () => {
        pullRequestsRepository.create.mockRejectedValue(makeE11000());
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
            fakeExistingPR,
        );

        await callHandleInitial();

        // The fix uses `findByNumberAndRepositoryId`. The bug was using
        // `findByNumberAndRepositoryName`. If anyone re-introduces the
        // name-based lookup in the catch block, this assertion fails.
        expect(
            pullRequestsRepository.findByNumberAndRepositoryName,
        ).not.toHaveBeenCalled();
        expect(
            pullRequestsRepository.findByNumberAndRepositoryId,
        ).toHaveBeenCalledTimes(1);
    });

    it('applies its own state to the row that won the insert', async () => {
        pullRequestsRepository.create.mockRejectedValue(makeE11000());
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue({
            ...fakeExistingPR,
            status: 'open',
            merged: false,
        });
        const merged = { ...fakeExistingPR, status: 'closed', merged: true };
        pullRequestsRepository.updateIfLifecycleUnchanged.mockResolvedValue(
            merged,
        );

        const result = await (service as any).handleInitialPullRequest(
            {
                number: 42,
                state: 'closed',
                merged: true,
                closed_at: '2026-12-09T13:00:00Z',
            },
            stubRepository,
            [],
            [],
            [],
            PlatformType.GITHUB,
            stubOrg,
        );

        expect(result).toBe(merged);
        expect(
            pullRequestsRepository.updateIfLifecycleUnchanged,
        ).toHaveBeenCalledWith(
            expect.objectContaining({ uuid: 'existing-pr-uuid' }),
            { status: 'open', merged: false, closedAt: undefined },
            {
                status: 'closed',
                merged: true,
                closedAt: '2026-12-09T13:00:00Z',
            },
        );
    });

    it('re-throws the original error when the fallback lookup also misses (non-recoverable case)', async () => {
        const e11000 = makeE11000();
        pullRequestsRepository.create.mockRejectedValue(e11000);
        // Fallback returns null (e.g. lookup raced, or different
        // `repository.id` between webhooks). We do NOT silently swallow
        // — the error propagates so the caller can fail loudly.
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
            null,
        );

        await expect(callHandleInitial()).rejects.toBe(e11000);
    });

    it('re-throws non-duplicate errors immediately, without consulting the lookup', async () => {
        const otherError = new Error('something else broke');
        pullRequestsRepository.create.mockRejectedValue(otherError);

        await expect(callHandleInitial()).rejects.toBe(otherError);
        expect(
            pullRequestsRepository.findByNumberAndRepositoryId,
        ).not.toHaveBeenCalled();
    });

    it('returns the freshly-created PR on the happy path (no race) — no fallback lookup', async () => {
        const fresh: any = { uuid: 'fresh-pr', ...fakeStructure };
        pullRequestsRepository.create.mockResolvedValue(fresh);

        const result = await callHandleInitial();

        expect(result).toBe(fresh);
        expect(
            pullRequestsRepository.findByNumberAndRepositoryId,
        ).not.toHaveBeenCalled();
    });
});

/**
 * Regression test for issue #2059 — two repositories that share a name.
 *
 * The save path resolved the existing record with
 * `findByNumberAndRepositoryName`, so two repositories of one organization
 * whose names collide across owners or providers (GitLab
 * `jairo.litman/kody-format-probe-1822` MR !2 and Bitbucket
 * `wellingtonsantana01/kody-format-probe-1822` PR #2) landed on ONE document:
 * the second save overwrote the first PR's suggestions and its feedback was
 * never attributed. The unique index has always been
 * `(number, repository.id, organizationId)` — the name was the wrong key, and
 * `repository.name` is mutable besides (a renamed repository would miss too).
 */
describe('PullRequestsService.aggregateAndSaveDataStructure — existing-PR identity (issue #2059)', () => {
    let service: PullRequestsService;
    let pullRequestsRepository: any;

    const stubRepository = {
        id: 'repo-uuid-stable',
        name: 'kody-format-probe-1822',
    };
    const stubOrg = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };

    beforeEach(() => {
        pullRequestsRepository = {
            create: jest.fn(),
            update: jest.fn(),
            appendPrLevelSuggestions: jest.fn(),
            findByNumberAndRepositoryId: jest.fn().mockResolvedValue(null),
            findByNumberAndRepositoryName: jest.fn().mockResolvedValue(null),
        };

        service = new PullRequestsService(
            pullRequestsRepository as any,
            {} as any,
        );

        // Only the identity lookup is under test: the helpers the save path
        // runs before and after it are stubbed out.
        jest.spyOn(
            service as any,
            'prefetchUsersForExtraction',
        ).mockResolvedValue(undefined);
        jest.spyOn(service as any, 'extractUser').mockResolvedValue(null);
        jest.spyOn(service as any, 'extractUsers').mockResolvedValue([]);
        jest.spyOn(
            service as any,
            'handleInitialPullRequest',
        ).mockResolvedValue(null);
        jest.spyOn(service as any, 'update').mockResolvedValue(null);
        // A state write is an update guarded by the stored state: these tests
        // read what was written from `update`, so it is handed over to it.
        jest.spyOn(
            service as any,
            'updateIfLifecycleUnchanged',
        ).mockImplementation(
            async (entity: any, _expected: any, patch: any) => {
                await (service as any).update(entity, patch);
                return { uuid: entity.uuid };
            },
        );
    });

    function callSave(repository: any) {
        return (service as any).aggregateAndSaveDataStructure(
            { number: 2, user: { username: 'someone' } },
            repository,
            [],
            [],
            [],
            PlatformType.BITBUCKET,
            stubOrg,
            [],
        );
    }

    function callSaveWithSuggestions(repository: any, suggestions: any[]) {
        return (service as any).aggregateAndSaveDataStructure(
            { number: 2, user: { username: 'someone' } },
            repository,
            [],
            [],
            [],
            PlatformType.BITBUCKET,
            stubOrg,
            [],
            suggestions,
        );
    }

    // The review saves the PR as it was when the review started. A close or
    // merge processed while it ran must survive that save.
    it('keeps the stored status, merged and closedAt when the review saves an existing PR', async () => {
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue({
            uuid: 'closed-meanwhile',
            status: 'closed',
        });
        jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        ).mockResolvedValue(null);

        await (service as any).aggregateAndSaveDataStructure(
            { number: 2, state: 'open', user: { username: 'someone' } },
            stubRepository,
            [],
            [],
            [],
            PlatformType.AZURE_REPOS,
            stubOrg,
            [],
            undefined,
            { keepStoredState: true },
        );

        const written = (service as any).update.mock.calls[0][1];
        expect(written).not.toHaveProperty('status');
        expect(written).not.toHaveProperty('merged');
        expect(written).not.toHaveProperty('closedAt');
        expect(written).toHaveProperty('updatedAt');
    });

    const saveState = (state: string) =>
        (service as any).aggregateAndSaveDataStructure(
            { number: 2, state, user: { username: 'someone' } },
            stubRepository,
            [],
            [],
            [],
            PlatformType.GITHUB,
            stubOrg,
        );

    it('writes the close a webhook carries over a stored open PR', async () => {
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue({
            uuid: 'open',
            status: 'open',
        });
        jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        ).mockResolvedValue(null);

        await saveState('closed');

        const written = (service as any).update.mock.calls[0][1];
        expect(written).toMatchObject({ status: 'closed' });
        expect(written).toHaveProperty('closedAt');
    });

    // Webhook jobs run in parallel: a synchronize sent before the merge can
    // be saved after it, still carrying `open`.
    it('leaves a stored merge alone on an open event, without asking the provider', async () => {
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue({
            uuid: 'merged',
            status: 'closed',
            merged: true,
        });
        jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        ).mockResolvedValue(null);
        const getPullRequest = jest.fn();
        (service as any).codeManagement = { getPullRequest };

        await saveState('open');

        expect(getPullRequest).not.toHaveBeenCalled();
        const written = (service as any).update.mock.calls[0][1];
        expect(written).not.toHaveProperty('status');
        expect(written).not.toHaveProperty('merged');
        expect(written).not.toHaveProperty('closedAt');
    });

    it('leaves a stored close alone on an open event the provider does not confirm', async () => {
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue({
            uuid: 'declined',
            status: 'closed',
            merged: false,
        });
        jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        ).mockResolvedValue(null);
        const getPullRequest = jest.fn().mockResolvedValue({ state: 'closed' });
        (service as any).codeManagement = { getPullRequest };

        await saveState('open');

        expect(getPullRequest).toHaveBeenCalledTimes(1);
        const written = (service as any).update.mock.calls[0][1];
        expect(written).not.toHaveProperty('status');
        expect(written).not.toHaveProperty('merged');
        expect(written).not.toHaveProperty('closedAt');
    });

    it('writes open over a stored close when the provider says the PR is open', async () => {
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue({
            uuid: 'reactivated',
            status: 'closed',
        });
        jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        ).mockResolvedValue(null);
        const getPullRequest = jest.fn().mockResolvedValue({ state: 'open' });
        (service as any).codeManagement = { getPullRequest };

        await saveState('open');

        expect(getPullRequest).toHaveBeenCalledWith(
            expect.objectContaining({ prNumber: 2, stateOnly: true }),
            PlatformType.GITHUB,
        );
        expect((service as any).update.mock.calls[0][1]).toMatchObject({
            status: 'open',
            merged: false,
        });
    });

    const saveOver = async (
        stored: Record<string, unknown>,
        incoming: Record<string, unknown>,
        platform: PlatformType,
    ) => {
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue({
            uuid: 'stored',
            ...stored,
        });
        jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        ).mockResolvedValue(null);
        (service as any).codeManagement = { getPullRequest: jest.fn() };
        await (service as any).aggregateAndSaveDataStructure(
            { number: 2, user: { username: 'someone' }, ...incoming },
            stubRepository,
            [],
            [],
            [],
            platform,
            stubOrg,
        );
        return (service as any).update.mock.calls[0][1];
    };

    it('stores an Azure completion as merged', async () => {
        const written = await saveOver(
            { status: 'open', merged: false },
            { status: 'completed', closedDate: '2026-12-09T13:00:00Z' },
            PlatformType.AZURE_REPOS,
        );

        expect(written).toMatchObject({
            status: 'closed',
            merged: true,
            closedAt: '2026-12-09T13:00:00Z',
        });
    });

    it('keeps a stored merge when an Azure completion arrives after it', async () => {
        const written = await saveOver(
            {
                status: 'closed',
                merged: true,
                closedAt: '2026-12-09T13:00:00Z',
            },
            { status: 'completed', closedDate: '' },
            PlatformType.AZURE_REPOS,
        );

        expect(written).toMatchObject({
            status: 'closed',
            merged: true,
            closedAt: '2026-12-09T13:00:00Z',
        });
    });

    it('keeps the close date of a merged GitLab MR on a later update', async () => {
        const written = await saveOver(
            {
                status: 'closed',
                merged: true,
                closedAt: '2026-12-09T13:00:00Z',
            },
            {
                state: 'merged',
                action: 'update',
                updated_at: '2026-12-15T08:00:00Z',
            },
            PlatformType.GITLAB,
        );

        expect(written).toMatchObject({
            status: 'closed',
            merged: true,
            closedAt: '2026-12-09T13:00:00Z',
        });
    });

    it('takes the merge date when a PR closed before is merged later', async () => {
        const written = await saveOver(
            {
                status: 'closed',
                merged: false,
                closedAt: '2026-11-02T10:00:00Z',
            },
            {
                state: 'closed',
                merged: true,
                closed_at: '2026-12-09T13:00:00Z',
                merged_at: '2026-12-09T13:00:00Z',
            },
            PlatformType.GITHUB,
        );

        expect(written).toMatchObject({
            status: 'closed',
            merged: true,
            closedAt: '2026-12-09T13:00:00Z',
        });
    });

    it('keeps the close date of a closed GitLab MR on a later label', async () => {
        const written = await saveOver(
            {
                status: 'closed',
                merged: false,
                closedAt: '2026-12-09T13:00:00Z',
            },
            {
                state: 'closed',
                action: 'update',
                updated_at: '2026-12-15T08:00:00Z',
            },
            PlatformType.GITLAB,
        );

        expect(written).toMatchObject({
            status: 'closed',
            closedAt: '2026-12-09T13:00:00Z',
        });
    });

    it('takes the date of a GitLab label on a merged MR over an older close', async () => {
        const written = await saveOver(
            {
                status: 'closed',
                merged: false,
                closedAt: '2026-11-02T10:00:00Z',
            },
            {
                state: 'merged',
                action: 'update',
                updated_at: '2026-12-09T13:00:00Z',
            },
            PlatformType.GITLAB,
        );

        expect(written).toMatchObject({
            status: 'closed',
            merged: true,
            closedAt: '2026-12-09T13:00:00Z',
        });
    });

    it('takes the date of a GitLab close after an earlier one', async () => {
        const written = await saveOver(
            {
                status: 'closed',
                merged: false,
                closedAt: '2026-11-02T10:00:00Z',
            },
            {
                state: 'closed',
                action: 'close',
                updated_at: '2026-12-09T13:00:00Z',
            },
            PlatformType.GITLAB,
        );

        expect(written).toMatchObject({
            status: 'closed',
            closedAt: '2026-12-09T13:00:00Z',
        });
    });

    it('stores the close date of a Bitbucket Data Center merge', async () => {
        const written = await saveOver(
            { status: 'open', merged: false },
            {
                state: 'MERGED',
                closedDate: Date.parse('2026-12-09T13:00:00Z'),
                updatedDate: Date.parse('2026-12-09T13:00:01Z'),
            },
            PlatformType.BITBUCKET,
        );

        expect(written).toMatchObject({
            status: 'closed',
            merged: true,
            closedAt: '2026-12-09T13:00:00.000Z',
        });
    });

    it('decides again from the stored state when another event changed it first', async () => {
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue({
            uuid: 'stored',
            status: 'closed',
            merged: false,
            closedAt: '2026-12-01T00:00:00Z',
        });
        jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        ).mockResolvedValue(null);
        const guarded = jest
            .spyOn(service as any, 'updateIfLifecycleUnchanged')
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ uuid: 'stored' });
        // Merged while this event waited.
        jest.spyOn(service as any, 'findLifecycle').mockResolvedValue({
            status: 'closed',
            merged: true,
            closedAt: '2026-12-09T13:00:00Z',
        });

        await (service as any).aggregateAndSaveDataStructure(
            {
                number: 2,
                user: { username: 'someone' },
                state: 'closed',
                merged: false,
                closed_at: null,
            },
            stubRepository,
            [],
            [],
            [],
            PlatformType.GITHUB,
            stubOrg,
        );

        expect(guarded).toHaveBeenCalledTimes(2);
        const [, expected, patch] = guarded.mock.calls[1] as any[];
        expect(expected).toMatchObject({ merged: true });
        expect(patch).toMatchObject({
            status: 'closed',
            merged: true,
            closedAt: '2026-12-09T13:00:00Z',
        });
    });

    it('keeps a GitHub merge when a later event carries `merged: false`', async () => {
        const written = await saveOver(
            {
                status: 'closed',
                merged: true,
                closedAt: '2026-12-09T13:00:00Z',
            },
            { state: 'closed', merged: false, closed_at: null },
            PlatformType.GITHUB,
        );

        expect(written).toMatchObject({
            status: 'closed',
            merged: true,
            closedAt: '2026-12-09T13:00:00Z',
        });
    });

    it('does not rewrite the state of a PR already stored open', async () => {
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue({
            uuid: 'open',
            status: 'open',
        });
        jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        ).mockResolvedValue(null);

        await saveState('open');

        expect((service as any).update.mock.calls[0][1]).not.toHaveProperty(
            'status',
        );
    });

    it('looks the existing PR up by repository.id and stops there when it matches', async () => {
        const byId = { uuid: 'by-id' };
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
            byId,
        );

        await callSave(stubRepository);

        expect(
            pullRequestsRepository.findByNumberAndRepositoryId,
        ).toHaveBeenCalledWith(
            2,
            stubRepository.id,
            stubOrg,
            expect.anything(),
        );
        // A name match is what merged two repositories into one record.
        expect(
            pullRequestsRepository.findByNumberAndRepositoryName,
        ).not.toHaveBeenCalled();
    });

    it('retries by name when the id lookup misses, so a legacy document is updated not duplicated', async () => {
        // A document stored before the id column was populated matches by name;
        // without the retry the save would create a second record for the same
        // PR and split its suggestions across two (#2076 review).
        const byName = { uuid: 'by-name' };
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
            null,
        );
        pullRequestsRepository.findByNumberAndRepositoryName.mockResolvedValue(
            byName,
        );

        await callSave(stubRepository);

        expect(
            pullRequestsRepository.findByNumberAndRepositoryName,
        ).toHaveBeenCalledWith(
            2,
            stubRepository.name,
            stubOrg,
            expect.anything(),
        );
        expect((service as any).update).toHaveBeenCalledWith(
            byName,
            expect.anything(),
        );
    });

    it('falls back to the name only when the provider gave no repository id', async () => {
        await callSave({ name: 'kody-format-probe-1822' });

        expect(
            pullRequestsRepository.findByNumberAndRepositoryName,
        ).toHaveBeenCalledWith(
            2,
            'kody-format-probe-1822',
            stubOrg,
            expect.anything(),
        );
        expect(
            pullRequestsRepository.findByNumberAndRepositoryId,
        ).not.toHaveBeenCalled();
    });

    it('never issues an unbounded name query when there is neither an id nor a name', async () => {
        // `{number, organizationId}` alone can match a DIFFERENT repository's
        // PR with the same number — the cross-repo contamination #2059 fixes.
        await callSave({});

        expect(
            pullRequestsRepository.findByNumberAndRepositoryName,
        ).not.toHaveBeenCalled();
        expect(
            pullRequestsRepository.findByNumberAndRepositoryId,
        ).not.toHaveBeenCalled();
    });

    it('passes a string id to the id lookup so a numeric provider id matches the stored value', async () => {
        // The write paths store `repository.id?.toString()` on a Mixed path
        // Mongoose does not cast; a raw numeric id would never match (#2076
        // review).
        await callSave({ id: 12345, name: 'kody-format-probe-1822' });

        expect(
            pullRequestsRepository.findByNumberAndRepositoryId,
        ).toHaveBeenCalledWith(2, '12345', stubOrg, expect.anything());
    });

    it('stays silent when both lookups miss, instead of warning about a foreign repository', async () => {
        // Every new pull request takes this path: the id lookup misses and the
        // name lookup finds nothing. The "different repository id" warning used
        // to fire here too, with `storedRepositoryId: undefined`, which read as
        // a cross-repository conflict on a PR that had never been stored
        // (#2076 review).
        const warn = jest.spyOn((service as any).logger, 'warn');

        await callSave(stubRepository);

        expect(warn).not.toHaveBeenCalled();
        expect((service as any).handleInitialPullRequest).toHaveBeenCalled();
    });

    it('rejects a name hit that belongs to another repository, creating instead of updating', async () => {
        // Two repositories of one organization share a name: the id lookup
        // misses and the name lookup returns the OTHER repository's document.
        // Updating it would rewrite its `repository.id` from this payload and
        // take this save's suggestions (#2076 review).
        const warn = jest.spyOn((service as any).logger, 'warn');
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
            null,
        );
        pullRequestsRepository.findByNumberAndRepositoryName.mockResolvedValue({
            uuid: 'other-repo-pr',
            number: 2,
            repository: {
                id: 'other-repo-uuid',
                name: 'kody-format-probe-1822',
            },
        });

        await callSave(stubRepository);

        expect((service as any).handleInitialPullRequest).toHaveBeenCalled();
        expect((service as any).update).not.toHaveBeenCalled();
        // The genuine conflict is still named, and now only for a hit.
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    storedRepositoryId: 'other-repo-uuid',
                }),
            }),
        );
    });

    it('appends pr-level suggestions to the id-resolved record, never a name lookup', async () => {
        const byId = {
            uuid: 'by-id',
            prLevelSuggestions: [{ id: 'old' }],
        };
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
            byId,
        );

        await callSaveWithSuggestions(stubRepository, [{ id: 'new' }]);

        // The append targets the record the identity lookup resolved, in one
        // atomic statement, so the service never rebuilds the array (#2076
        // review).
        expect(
            pullRequestsRepository.appendPrLevelSuggestions,
        ).toHaveBeenCalledWith(byId, [{ id: 'new' }]);
        // A fresh name lookup here could return a same-named foreign repo.
        expect(
            pullRequestsRepository.findByNumberAndRepositoryName,
        ).not.toHaveBeenCalled();
    });

    it('appends to the identity-resolved record with no re-read', async () => {
        // `existingPR` is the identity lookup's snapshot and it is the target:
        // the append is one atomic statement now, so nothing needs re-reading
        // before it - and nothing can be dropped between a read and a write
        // (#2076 review).
        const snapshot = {
            uuid: 'snapshot',
            repository: { id: 'repo-uuid-stable' },
            prLevelSuggestions: [{ id: 'old' }],
        };
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
            snapshot,
        );

        await callSaveWithSuggestions(stubRepository, [{ id: 'new' }]);

        expect(
            pullRequestsRepository.appendPrLevelSuggestions,
        ).toHaveBeenCalledWith(snapshot, [{ id: 'new' }]);
        // Exactly one lookup: the identity one at the start of the save.
        expect(
            pullRequestsRepository.findByNumberAndRepositoryId,
        ).toHaveBeenCalledTimes(1);
    });

    it('hands the new batch over untouched, with no array to rebuild', async () => {
        // The merge belongs to the database now (`$push`), so the service never
        // rebuilds the array from a snapshot - which is what could erase stored
        // suggestions when that snapshot was empty or stale (#2076 review).
        const snapshot = {
            uuid: 'snapshot',
            repository: { id: 'repo-uuid-stable' },
            prLevelSuggestions: [{ id: 'old' }],
        };
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
            snapshot,
        );

        await callSaveWithSuggestions(stubRepository, [{ id: 'new' }]);

        const [, batch] = (
            pullRequestsRepository.appendPrLevelSuggestions as jest.Mock
        ).mock.calls[0];
        expect(batch).toEqual([{ id: 'new' }]);
    });

    it('logs and continues when appending pr-level suggestions fails', async () => {
        // The main save is already committed; a rejection on the append must
        // not fail the webhook/review event (#2076 review).
        const byId = { uuid: 'by-id', repository: { id: 'repo-uuid-stable' } };
        pullRequestsRepository.findByNumberAndRepositoryId.mockResolvedValue(
            byId,
        );
        jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        ).mockResolvedValue({ handled: true });
        const loggerSpy = jest
            .spyOn((service as any).logger, 'error')
            .mockImplementation(() => {});
        // The main save resolves; the append rejects.
        (service as any).update.mockResolvedValueOnce(null);
        jest.spyOn(
            service as any,
            'appendPrLevelSuggestions',
        ).mockRejectedValue(new Error('mongo down'));

        await expect(
            callSaveWithSuggestions(stubRepository, [{ id: 'new' }]),
        ).resolves.toBeDefined();

        expect(loggerSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Failed to append PR level suggestions',
            }),
        );
        expect((service as any).handleExistingPullRequest).toHaveBeenCalled();
    });
});

describe('PullRequestsService.aggregateAndSaveDataStructure — an event that changes no file', () => {
    const stubRepository = { id: 'repo-1', name: 'repo' };
    const stubOrg = { organizationId: 'org-1', teamId: 'team-1' };
    const storedPR = {
        uuid: 'pr-uuid-1',
        organizationId: 'org-1',
        repository: { id: 'repo-1', name: 'repo' },
    };
    let service: PullRequestsService;
    let pullRequestsRepository: any;

    beforeEach(() => {
        pullRequestsRepository = {
            findByNumberAndRepositoryId: jest.fn().mockResolvedValue(storedPR),
            findByNumberAndRepositoryName: jest.fn().mockResolvedValue(null),
            update: jest.fn().mockResolvedValue(storedPR),
            // A close is written guarded by the stored state.
            updateIfLifecycleUnchanged: jest.fn().mockResolvedValue(storedPR),
            appendPrLevelSuggestions: jest.fn(),
        };
        service = new PullRequestsService(
            pullRequestsRepository as any,
            {} as any,
        );
        jest.spyOn(
            service as any,
            'prefetchUsersForExtraction',
        ).mockResolvedValue(undefined);
        jest.spyOn(service as any, 'extractUser').mockResolvedValue(null);
        jest.spyOn(service as any, 'extractUsers').mockResolvedValue([]);
    });

    const save = (options?: { filesUnchanged?: boolean }) =>
        service.aggregateAndSaveDataStructure(
            { number: 2, state: 'closed', user: { username: 'someone' } },
            stubRepository,
            [],
            [],
            [],
            PlatformType.GITHUB,
            stubOrg,
            [],
            undefined,
            options,
        );

    it('writes the lifecycle once and leaves files and commits alone', async () => {
        const handleExisting = jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        );

        await save({ filesUnchanged: true });

        expect(handleExisting).not.toHaveBeenCalled();
        expect(pullRequestsRepository.update).not.toHaveBeenCalled();
        expect(
            pullRequestsRepository.updateIfLifecycleUnchanged,
        ).toHaveBeenCalledTimes(1);
        const [, , written] =
            pullRequestsRepository.updateIfLifecycleUnchanged.mock.calls[0];
        expect(written).not.toHaveProperty('commits');
        expect(written).toHaveProperty('status');
    });

    it('reads the stored PR without its files', async () => {
        await save({ filesUnchanged: true });

        const projection =
            pullRequestsRepository.findByNumberAndRepositoryId.mock.calls[0][3];
        expect(projection).toMatchObject({ files: 0 });
    });

    it('still writes the commits of an event that fetched them', async () => {
        jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        ).mockResolvedValue(storedPR);

        await save();

        const [, , written] =
            pullRequestsRepository.updateIfLifecycleUnchanged.mock.calls[0];
        expect(written).toHaveProperty('commits', []);
    });
});

// The code host refused the credential, so the files and commits were not
// read: the record says so until an event reads them.
describe('PullRequestsService — a pull request saved without its files', () => {
    const stubRepository = { id: 'repo-1', name: 'repo' };
    const stubOrg = { organizationId: 'org-1', teamId: 'team-1' };
    let stored: Record<string, unknown> | null;
    let service: PullRequestsService;
    let pullRequestsRepository: any;

    beforeEach(() => {
        stored = {
            uuid: 'pr-uuid-1',
            organizationId: 'org-1',
            repository: { id: 'repo-1', name: 'repo' },
        };
        pullRequestsRepository = {
            findByNumberAndRepositoryId: jest.fn(async () => stored),
            findByNumberAndRepositoryName: jest.fn().mockResolvedValue(null),
            create: jest.fn(async (pr: unknown) => pr),
            update: jest.fn(async () => stored),
            updateIfLifecycleUnchanged: jest.fn(async () => stored),
            appendPrLevelSuggestions: jest.fn(),
        };
        service = new PullRequestsService(
            pullRequestsRepository as any,
            {} as any,
        );
        jest.spyOn(
            service as any,
            'prefetchUsersForExtraction',
        ).mockResolvedValue(undefined);
        jest.spyOn(service as any, 'extractUser').mockResolvedValue(null);
        jest.spyOn(service as any, 'extractUsers').mockResolvedValue([]);
        jest.spyOn(
            service as any,
            'handleExistingPullRequest',
        ).mockResolvedValue(stored);
        jest.spyOn(
            service as any,
            'initializeCodeReviewStructure',
        ).mockResolvedValue({ number: 2, files: [], commits: [] });
    });

    const save = (options?: SaveDataStructureOptions) =>
        service.aggregateAndSaveDataStructure(
            { number: 2, state: 'open', user: { username: 'someone' } },
            stubRepository,
            [],
            [],
            [],
            PlatformType.GITHUB,
            stubOrg,
            [],
            undefined,
            options,
        );
    const written = () => {
        const calls = [
            ...pullRequestsRepository.updateIfLifecycleUnchanged.mock.calls.map(
                (call: unknown[]) => call[2],
            ),
            ...pullRequestsRepository.update.mock.calls.map(
                (call: unknown[]) => call[1],
            ),
        ];
        expect(calls).toHaveLength(1);
        return calls[0];
    };

    it('marks a new pull request whose files could not be read', async () => {
        stored = null;

        await save({ filesUnchanged: true, filesPending: true });

        expect(pullRequestsRepository.create.mock.calls[0][0]).toMatchObject({
            filesPending: true,
        });
    });

    it('leaves a new pull request with its files unmarked', async () => {
        stored = null;

        await save();

        expect(
            pullRequestsRepository.create.mock.calls[0][0],
        ).not.toHaveProperty('filesPending');
    });

    it('marks a stored pull request whose files could not be read', async () => {
        await save({ filesUnchanged: true, filesPending: true });

        expect(written()).toHaveProperty('filesPending', true);
    });

    it('clears the mark once an event writes the files', async () => {
        stored!.filesPending = true;

        await save();

        expect(written()).toHaveProperty('filesPending', false);
    });

    it("clears the mark on the review's save too", async () => {
        stored!.filesPending = true;

        await save({ keepStoredState: true });

        expect(written()).toHaveProperty('filesPending', false);
    });

    it('keeps the mark through an event that read no files', async () => {
        stored!.filesPending = true;

        await save({ filesUnchanged: true });

        expect(written()).not.toHaveProperty('filesPending');
    });

    it('writes nothing about it on a pull request that was never marked', async () => {
        await save();

        expect(written()).not.toHaveProperty('filesPending');
    });

    describe('hasPendingFiles', () => {
        it('reads only the mark of the pull request, found by repository id', async () => {
            stored!.filesPending = true;

            await expect(
                service.hasPendingFiles(2, stubRepository, stubOrg),
            ).resolves.toBe(true);
            expect(
                pullRequestsRepository.findByNumberAndRepositoryId,
            ).toHaveBeenCalledWith(2, 'repo-1', stubOrg, {
                'filesPending': 1,
                'repository.id': 1,
            });
        });

        it('is false for a pull request without the mark, or not stored', async () => {
            await expect(
                service.hasPendingFiles(2, stubRepository, stubOrg),
            ).resolves.toBe(false);

            stored = null;
            await expect(
                service.hasPendingFiles(2, stubRepository, stubOrg),
            ).resolves.toBe(false);
        });
    });
});

// A file whose rewrite would change nothing is not rewritten. The check has to
// tell a real change from the shapes Mongo hands back (absent vs empty, keys
// in another order).
describe('PullRequestsService — when a stored file counts as unchanged', () => {
    const unchanged = (
        stored: Record<string, unknown>,
        fields: Record<string, unknown>,
        budgeted: { patch: string; truncated?: boolean },
    ): boolean =>
        (PullRequestsService as any).fileIsUnchanged(stored, fields, budgeted);

    const stored = {
        patch: '@@ -1 +1 @@',
        patchTruncated: false,
        status: 'modified',
        added: 3,
        deleted: 1,
        changes: 4,
        reviewMode: 'heavy',
        codeReviewModelUsed: { generateSuggestions: 'gen', safeguard: 'safe' },
    };
    const fields = {
        status: 'modified',
        added: 3,
        deleted: 1,
        changes: 4,
        reviewMode: 'heavy',
        // Same object, keys in another order.
        codeReviewModelUsed: { safeguard: 'safe', generateSuggestions: 'gen' },
    };
    const budgeted = { patch: '@@ -1 +1 @@', truncated: false };

    it('is unchanged when every compared field matches, whatever the key order', () => {
        expect(unchanged(stored, fields, budgeted)).toBe(true);
    });

    it('leaves updatedAt out: a save always carries a fresh one', () => {
        expect(
            unchanged(
                { ...stored, updatedAt: '2026-11-01T00:00:00.000Z' },
                { ...fields, updatedAt: new Date().toISOString() },
                budgeted,
            ),
        ).toBe(true);
    });

    it('reads absent, null and empty the same', () => {
        expect(
            unchanged(
                { ...stored, reviewMode: undefined, patchTruncated: undefined },
                { ...fields, reviewMode: '' },
                { patch: '@@ -1 +1 @@' },
            ),
        ).toBe(true);
        expect(
            unchanged(
                { ...stored, added: null },
                { ...fields, added: 0 },
                budgeted,
            ),
        ).toBe(true);
    });

    it.each([
        ['the patch', {}, { patch: '@@ -1 +2 @@' }],
        ['the truncation flag', {}, { patch: '@@ -1 +1 @@', truncated: true }],
        ['the status', { status: 'renamed' }, undefined],
        ['the lines added', { added: 4 }, undefined],
        ['the lines deleted', { deleted: 2 }, undefined],
        ['the changes', { changes: 5 }, undefined],
        ['the review mode', { reviewMode: 'light' }, undefined],
        [
            'the model used',
            {
                codeReviewModelUsed: {
                    generateSuggestions: 'other',
                    safeguard: 'safe',
                },
            },
            undefined,
        ],
    ])('is changed when %s differs', (_label, fieldChange, patchChange) => {
        expect(
            unchanged(
                stored,
                { ...fields, ...fieldChange },
                patchChange ?? budgeted,
            ),
        ).toBe(false);
    });
});
