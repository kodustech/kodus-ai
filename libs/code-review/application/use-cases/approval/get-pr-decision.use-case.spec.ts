import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { GetPrDecisionUseCase } from './get-pr-decision.use-case';

const run = (
    uuid: string,
    approvalDecision?: object,
    status = AutomationStatus.SUCCESS,
): {
    uuid: string;
    status: AutomationStatus;
    createdAt: Date;
    dataExecution: Record<string, any>;
} => ({
    uuid,
    status,
    createdAt: new Date('2026-12-10T10:00:00Z'),
    dataExecution: approvalDecision ? { approvalDecision } : {},
});

const params = {
    organizationId: 'org',
    teamId: 'team',
    repositoryId: 'repo',
    prNumber: 7,
};

const hold = { kind: 'hold', reason: 'Risk rule: `Billing`.' };

describe('GetPrDecisionUseCase', () => {
    /** Shaped like the repository: a page query returns its slice and `total: 0`. */
    const build = (
        rows: ReturnType<typeof run>[],
        getPullRequest: jest.Mock = jest.fn().mockResolvedValue(null),
        selections: Array<{ connection: string; repositories: object[] }> = [
            {
                connection: 'conn-1',
                repositories: [{ id: 'repo', name: 'web' }],
            },
        ],
    ) => {
        const find = jest.fn(async (q: { skip?: number; take?: number }) => ({
            data: rows.slice(q.skip ?? 0, (q.skip ?? 0) + (q.take ?? 30)),
            total: 0,
        }));
        return {
            find,
            useCase: new GetPrDecisionUseCase(
                { findPullRequestExecutionsByOrganizationAndTeam: find } as any,
                { getPullRequest } as any,
                {
                    findAllOfTeamByConfigKey: jest.fn(async () =>
                        selections.map((selection) => ({
                            integration: { uuid: selection.connection },
                            configValue: selection.repositories,
                        })),
                    ),
                } as any,
            ),
        };
    };

    it('skips newer runs that stored no decision and shows the hold behind them', async () => {
        const { useCase } = build([
            run('newer-without-decision'),
            run('held', hold),
        ]);

        const view = await useCase.execute(params);

        expect(view?.executionId).toBe('held');
        expect(view?.decision?.kind).toBe('hold');
        expect(view?.isLatestRun).toBe(false);
    });

    it('keeps the newest decision when a later run approved', async () => {
        const { useCase } = build([
            run('approved', { kind: 'approve', reason: 'Approved.' }),
            run('held', hold),
        ]);

        const view = await useCase.execute(params);

        expect(view?.executionId).toBe('approved');
        expect(view?.isLatestRun).toBe(true);
    });

    it("counts the approval check's re-decision on a run with no review decision", async () => {
        const recheck = {
            ...run('custom-agent-run'),
            dataExecution: {
                approvalRecheck: {
                    kind: 'hold',
                    reason: 'Run a complete PR review before automatic approval.',
                },
            },
        };
        const { useCase } = build([
            recheck,
            run('approved', { kind: 'approve', reason: 'Approved.' }),
        ]);

        const view = await useCase.execute(params);

        expect(view?.executionId).toBe('custom-agent-run');
        expect(view?.decision?.kind).toBe('hold');
        expect(view?.isLatestRun).toBe(true);
    });

    it("keeps the review's policies, risk and commit under a skipped run's hold", async () => {
        const skipped = {
            ...run('skipped', undefined, AutomationStatus.SKIPPED),
            dataExecution: {
                approvalRecheck: {
                    kind: 'hold',
                    reason: 'The latest review did not complete.',
                },
            },
        };
        const review = {
            ...run('review', {
                kind: 'out-of-scope',
                reason: 'No approval policy matched.',
                reviewedHeadSha: 'sha-reviewed',
                policies: [
                    {
                        policyId: 'p1',
                        policyName: 'Docs',
                        status: 'not-matched',
                        reason: 'outside-included-files',
                    },
                ],
            }),
            createdAt: new Date('2026-12-10T09:00:00Z'),
        };
        review.dataExecution = {
            ...review.dataExecution,
            riskAssessment: {
                status: 'assessed',
                riskIdentified: false,
                reason: 'Fine.',
            },
        } as any;
        const { useCase } = build([skipped, review]);

        const view = await useCase.execute(params);

        expect(view?.executionId).toBe('skipped');
        expect(view?.decision?.reason).toBe(
            'The latest review did not complete.',
        );
        expect(view?.policies.map((p) => p.id)).toEqual(['p1']);
        expect(view?.risk?.reason).toBe('Fine.');
        expect(view?.reviewedHeadSha).toBe('sha-reviewed');
        expect(view?.reviewedAt).toBe('2026-12-10T09:00:00.000Z');
    });

    it('returns null when no run stored a decision', async () => {
        const { useCase } = build([run('a'), run('b')]);

        expect(await useCase.execute(params)).toBeNull();
    });

    it('finds a decision more than ten runs back', async () => {
        const rows = [
            ...Array.from({ length: 12 }, (_, i) => run(`n${i}`)),
            run('held', hold),
        ];
        const { useCase, find } = build(rows);

        expect((await useCase.execute(params))?.executionId).toBe('held');
        expect(find.mock.calls[1][0]).toMatchObject({ skip: 10, take: 10 });
    });

    it('stops after five pages', async () => {
        const { useCase, find } = build(
            Array.from({ length: 80 }, (_, i) => run(`n${i}`)),
        );

        expect(await useCase.execute(params)).toBeNull();
        expect(find).toHaveBeenCalledTimes(5);
    });

    it('does not call the earlier decision outdated while a review is running', async () => {
        const { useCase } = build([
            run('running', undefined, AutomationStatus.IN_PROGRESS),
            run('held', hold),
        ]);

        const view = await useCase.execute(params);

        expect(view?.executionId).toBe('held');
        expect(view?.reviewInProgress).toBe(true);
        expect(view?.isLatestRun).toBe(true);
    });

    describe('one run, by its id', () => {
        const named = { ...params, repositoryName: 'web' };
        const withPolicy = (uuid: string, policyId: string) => ({
            ...run(uuid, {
                kind: 'out-of-scope',
                reason: 'No approval policy matched.',
                reviewedHeadSha: `sha-${uuid}`,
                policies: [
                    {
                        policyId,
                        policyName: policyId,
                        status: 'not-matched',
                        reason: 'outside-included-files',
                    },
                ],
            }),
        });
        /** Shaped like the repository's `find`: the rows with the asked id. */
        const buildById = (
            rows: ReturnType<typeof run>[],
            getPullRequest: jest.Mock = jest.fn().mockResolvedValue(null),
        ) => {
            const find = jest.fn(async (filter: { uuid?: string }) =>
                rows.filter((row) => row.uuid === filter.uuid),
            );
            const page = jest.fn();
            return {
                find,
                page,
                useCase: new GetPrDecisionUseCase(
                    {
                        find,
                        findPullRequestExecutionsByOrganizationAndTeam: page,
                    } as any,
                    { getPullRequest } as any,
                    { findAllOfTeamByConfigKey: jest.fn(async () => []) } as any,
                ),
            };
        };

        it("returns that run's decision, policies and risk, not the newest one", async () => {
            const past = withPolicy('past', 'p-past');
            past.dataExecution.riskAssessment = {
                status: 'assessed',
                riskIdentified: true,
                reason: 'Touches billing.',
            };
            const { useCase } = buildById([
                run('newest', { kind: 'approve', reason: 'Approved.' }),
                past,
            ]);

            const view = await useCase.execute({
                ...params,
                executionId: 'past',
            });

            expect(view?.executionId).toBe('past');
            expect(view?.decision?.kind).toBe('out-of-scope');
            expect(view?.policies.map((p) => p.id)).toEqual(['p-past']);
            expect(view?.risk?.reason).toBe('Touches billing.');
            expect(view?.reviewedHeadSha).toBe('sha-past');
        });

        it("reads the run in one query scoped to this PR, so another PR's run id finds nothing", async () => {
            const { useCase, find, page } = buildById([
                run('mine', hold),
                run('also-mine', hold),
            ]);

            const view = await useCase.execute({
                ...params,
                executionId: 'other-pr-run',
            });

            expect(view).toBeNull();
            expect(find).toHaveBeenCalledTimes(1);
            expect(find).toHaveBeenCalledWith({
                uuid: 'other-pr-run',
                repositoryId: 'repo',
                pullRequestNumber: 7,
                teamAutomation: {
                    team: { uuid: 'team', organization: { uuid: 'org' } },
                },
            });
            expect(page).not.toHaveBeenCalled();
        });

        it('returns null for a run still in progress, which has not decided', async () => {
            const { useCase } = buildById([
                run('running', hold, AutomationStatus.IN_PROGRESS),
            ]);

            expect(
                await useCase.execute({ ...params, executionId: 'running' }),
            ).toBeNull();
        });

        it('returns null for a finished run that stored no decision', async () => {
            const { useCase } = buildById([run('plain'), run('held', hold)]);

            expect(
                await useCase.execute({ ...params, executionId: 'plain' }),
            ).toBeNull();
        });

        it("shows a skipped run's own re-check, never another run's policies", async () => {
            const skipped = {
                ...run('skipped', undefined, AutomationStatus.SKIPPED),
                dataExecution: {
                    approvalRecheck: {
                        kind: 'hold',
                        reason: 'The latest review did not complete.',
                    },
                },
            };
            const { useCase } = buildById([
                skipped,
                withPolicy('review', 'p-review'),
            ]);

            const view = await useCase.execute({
                ...params,
                executionId: 'skipped',
            });

            expect(view?.executionId).toBe('skipped');
            expect(view?.decision?.reason).toBe(
                'The latest review did not complete.',
            );
            expect(view?.policies).toEqual([]);
        });

        it('describes the run only: no provider call and nothing about the PR now', async () => {
            const getPullRequest = jest
                .fn()
                .mockResolvedValue({ head: { sha: 'new2' } });
            const { useCase } = buildById(
                [
                    run('running', undefined, AutomationStatus.IN_PROGRESS),
                    withPolicy('past', 'p1'),
                ],
                getPullRequest,
            );

            const view = await useCase.execute({
                ...named,
                executionId: 'past',
            });

            expect(view?.executionId).toBe('past');
            expect(getPullRequest).not.toHaveBeenCalled();
            expect(view).not.toHaveProperty('currentHeadSha');
            expect(view).not.toHaveProperty('isLatestRun');
            expect(view).not.toHaveProperty('reviewInProgress');
        });

        it('finds a run however many runs came after it', async () => {
            const { useCase, find } = buildById([
                ...Array.from({ length: 150 }, (_, i) => run(`n${i}`, hold)),
                withPolicy('old', 'p-old'),
            ]);

            const view = await useCase.execute({
                ...params,
                executionId: 'old',
            });

            expect(view?.executionId).toBe('old');
            expect(view?.policies.map((p) => p.id)).toEqual(['p-old']);
            expect(find).toHaveBeenCalledTimes(1);
        });

        it('returns null when the lookup fails', async () => {
            const { useCase, find } = buildById([]);
            find.mockResolvedValueOnce(undefined as any);

            expect(
                await useCase.execute({ ...params, executionId: 'any' }),
            ).toBeNull();
        });
    });

    describe('the head the PR has now', () => {
        const withSha = [run('held', { ...hold, reviewedHeadSha: 'old1' })];
        const named = { ...params, repositoryName: 'web' };

        it('reads it from the provider and returns it beside the reviewed one', async () => {
            const getPullRequest = jest
                .fn()
                .mockResolvedValue({ head: { sha: 'new2' } });
            const { useCase } = build(withSha, getPullRequest);

            const view = await useCase.execute(named);

            expect(view?.reviewedHeadSha).toBe('old1');
            expect(view?.currentHeadSha).toBe('new2');
            expect(getPullRequest).toHaveBeenCalledWith(
                expect.objectContaining({
                    repository: { id: 'repo', name: 'web' },
                    prNumber: 7,
                }),
            );
        });

        it('reads it from the repository selected with the id, on its connection, whatever name the request carries', async () => {
            const getPullRequest = jest
                .fn()
                .mockResolvedValue({ head: { sha: 'new2' } });
            const { useCase } = build(withSha, getPullRequest, [
                {
                    connection: 'conn-1',
                    repositories: [{ id: 'x', name: 'a' }],
                },
                {
                    connection: 'conn-2',
                    repositories: [{ id: 'repo', name: 'web' }],
                },
            ]);

            await useCase.execute({ ...params, repositoryName: 'another' });

            expect(getPullRequest).toHaveBeenCalledTimes(1);
            expect(getPullRequest).toHaveBeenCalledWith({
                organizationAndTeamData: {
                    organizationId: 'org',
                    teamId: 'team',
                    integrationId: 'conn-2',
                },
                repository: { id: 'repo', name: 'web' },
                prNumber: 7,
            });
        });

        it('does not ask the provider about a repository the workspace did not select', async () => {
            const getPullRequest = jest
                .fn()
                .mockResolvedValue({ head: { sha: 'new2' } });
            const { useCase } = build(withSha, getPullRequest, [
                {
                    connection: 'conn-1',
                    repositories: [{ id: 'selected', name: 'web' }],
                },
            ]);

            const view = await useCase.execute(named);

            expect(getPullRequest).not.toHaveBeenCalled();
            expect(view?.decision?.kind).toBe('hold');
            expect(view?.currentHeadSha).toBeUndefined();
        });

        it('does not ask the provider when two connections select a repository with the id', async () => {
            const getPullRequest = jest
                .fn()
                .mockResolvedValue({ head: { sha: 'new2' } });
            const { useCase } = build(withSha, getPullRequest, [
                {
                    connection: 'conn-1',
                    repositories: [{ id: 'repo', name: 'web' }],
                },
                {
                    connection: 'conn-2',
                    repositories: [{ id: 'repo', name: 'api' }],
                },
            ]);

            await useCase.execute({ ...params, repositoryName: 'api' });

            expect(getPullRequest).not.toHaveBeenCalled();
        });

        it('leaves it out, never guessing, when the provider call fails', async () => {
            const { useCase } = build(
                withSha,
                jest.fn().mockRejectedValue(new Error('rate limited')),
            );

            const view = await useCase.execute(named);

            expect(view?.decision?.kind).toBe('hold');
            expect(view?.currentHeadSha).toBeUndefined();
        });

        it('leaves it out when the provider is slower than the wait', async () => {
            jest.useFakeTimers();
            try {
                const { useCase } = build(
                    withSha,
                    jest.fn(() => new Promise(() => undefined)),
                );
                const pending = useCase.execute(named);
                await jest.advanceTimersByTimeAsync(3000);
                expect((await pending)?.currentHeadSha).toBeUndefined();
            } finally {
                jest.useRealTimers();
            }
        });

        it('reads the provider once for every poll within the cache window', async () => {
            jest.useFakeTimers({ now: new Date('2026-12-10T11:00:00Z') });
            try {
                const getPullRequest = jest
                    .fn()
                    .mockResolvedValue({ head: { sha: 'new2' } });
                const { useCase } = build(withSha, getPullRequest);
                await useCase.execute(named);
                await jest.advanceTimersByTimeAsync(30_000);
                await useCase.execute(named);
                expect(getPullRequest).toHaveBeenCalledTimes(1);
                await jest.advanceTimersByTimeAsync(31_000);
                await useCase.execute(named);
                expect(getPullRequest).toHaveBeenCalledTimes(2);
            } finally {
                jest.useRealTimers();
            }
        });

        it('reads again when a decision was stored after the cached read', async () => {
            jest.useFakeTimers({ now: new Date('2026-12-10T11:00:00Z') });
            try {
                const rows = [run('old', { ...hold, reviewedHeadSha: 'a1' })];
                const getPullRequest = jest
                    .fn()
                    .mockResolvedValueOnce({
                        head: { sha: 'a1' + 'f'.repeat(38) },
                    })
                    .mockResolvedValue({
                        head: { sha: 'b2' + 'f'.repeat(38) },
                    });
                const { useCase } = build(rows, getPullRequest);
                await useCase.execute(named);
                // The author pushed b2; its review stored a decision 20s later.
                await jest.advanceTimersByTimeAsync(20_000);
                rows.unshift({
                    ...run('new', {
                        ...hold,
                        reviewedHeadSha: 'b2' + 'f'.repeat(38),
                    }),
                    createdAt: new Date('2026-12-10T11:00:15Z'),
                });
                const view = await useCase.execute(named);
                expect(view?.executionId).toBe('new');
                expect(getPullRequest).toHaveBeenCalledTimes(2);
                expect(view?.currentHeadSha).toBeUndefined();
            } finally {
                jest.useRealTimers();
            }
        });

        it('is not a different head when the webhook sha is a prefix of the full one', async () => {
            const { useCase } = build(
                [run('held', { ...hold, reviewedHeadSha: 'abc1234def56' })],
                jest.fn().mockResolvedValue({
                    head: { sha: 'abc1234def56' + '0'.repeat(28) },
                }),
            );
            expect(
                (await useCase.execute(named))?.currentHeadSha,
            ).toBeUndefined();
        });

        it('does not call the provider without a repository name or a reviewed commit', async () => {
            const getPullRequest = jest.fn();
            await build(withSha, getPullRequest).useCase.execute(params);
            await build([run('held', hold)], getPullRequest).useCase.execute(
                named,
            );
            expect(getPullRequest).not.toHaveBeenCalled();
        });
    });
});
