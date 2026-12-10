import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { GetPrDecisionUseCase } from './get-pr-decision.use-case';

const run = (
    uuid: string,
    approvalDecision?: object,
    status = AutomationStatus.SUCCESS,
) => ({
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
    const build = (rows: ReturnType<typeof run>[]) => {
        const find = jest.fn(async (q: { skip?: number; take?: number }) => ({
            data: rows.slice(q.skip ?? 0, (q.skip ?? 0) + (q.take ?? 30)),
            total: 0,
        }));
        return {
            find,
            useCase: new GetPrDecisionUseCase({
                findPullRequestExecutionsByOrganizationAndTeam: find,
            } as any),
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
});
