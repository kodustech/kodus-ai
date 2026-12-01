import { GetBusinessLogicIntentUseCase } from './get-business-logic-intent.use-case';

function build(readable: string[] | null) {
    const insights = { intent: jest.fn(async () => ({ pullRequests: 3 })) };
    const useCase = new GetBusinessLogicIntentUseCase(
        insights as any,
        { getRepositoryScope: jest.fn(async () => readable) } as any,
        { user: { organization: { uuid: 'org-1' } } } as any,
    );
    return { useCase, insights };
}

const period = { startDate: '2026-11-15', endDate: '2026-11-30' };

describe('GetBusinessLogicIntentUseCase · the Cockpit numbers', () => {
    it('counts only the repositories a repository admin may read', async () => {
        const { useCase, insights } = build(['repo-1']);

        await useCase.execute(period);

        expect(insights.intent).toHaveBeenCalledWith(
            'org-1',
            expect.objectContaining({ repositoryIds: ['repo-1'] }),
        );
    });

    it('shows a caller who may read no repository empty numbers, not the org', async () => {
        const { useCase, insights } = build([]);

        const numbers = await useCase.execute(period);

        expect(insights.intent).not.toHaveBeenCalled();
        expect(numbers).toMatchObject({ pullRequests: 0, ranOn: 0 });
    });
});
