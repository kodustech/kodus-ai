import { GetPrDecisionUseCase } from './get-pr-decision.use-case';

const run = (uuid: string, approvalDecision?: object) => ({
    uuid,
    createdAt: new Date('2026-12-10T10:00:00Z'),
    dataExecution: approvalDecision ? { approvalDecision } : {},
});

const params = {
    organizationId: 'org',
    teamId: 'team',
    repositoryId: 'repo',
    prNumber: 7,
};

describe('GetPrDecisionUseCase', () => {
    const build = (data: unknown[]) => {
        const find = jest.fn().mockResolvedValue({ data });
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
            run('held', { kind: 'hold', reason: 'Risk rule: `Billing`.' }),
        ]);

        const view = await useCase.execute(params);

        expect(view?.executionId).toBe('held');
        expect(view?.decision?.kind).toBe('hold');
        expect(view?.isLatestRun).toBe(false);
    });

    it('keeps the newest decision when a later run approved', async () => {
        const { useCase } = build([
            run('approved', { kind: 'approve', reason: 'Approved.' }),
            run('held', { kind: 'hold', reason: 'Risk.' }),
        ]);

        const view = await useCase.execute(params);

        expect(view?.executionId).toBe('approved');
        expect(view?.isLatestRun).toBe(true);
    });

    it('returns null when no run stored a decision', async () => {
        const { useCase } = build([run('a'), run('b')]);

        expect(await useCase.execute(params)).toBeNull();
    });

    it('looks past the first page for the latest stored decision', async () => {
        const first = Array.from({ length: 10 }, (_, i) => run(`n${i}`));
        const find = jest
            .fn()
            .mockResolvedValueOnce({ data: first, total: 11 })
            .mockResolvedValueOnce({
                data: [run('held', { kind: 'hold', reason: 'Risk.' })],
                total: 11,
            });
        const useCase = new GetPrDecisionUseCase({
            findPullRequestExecutionsByOrganizationAndTeam: find,
        } as any);

        const view = await useCase.execute(params);

        expect(view?.executionId).toBe('held');
        expect(view?.isLatestRun).toBe(false);
        expect(find.mock.calls[1][0]).toMatchObject({ skip: 10, take: 10 });
    });

    it('stops after five pages', async () => {
        const find = jest.fn().mockResolvedValue({
            data: Array.from({ length: 10 }, (_, i) => run(`n${i}`)),
            total: 500,
        });
        const useCase = new GetPrDecisionUseCase({
            findPullRequestExecutionsByOrganizationAndTeam: find,
        } as any);

        expect(await useCase.execute(params)).toBeNull();
        expect(find).toHaveBeenCalledTimes(5);
    });
});
