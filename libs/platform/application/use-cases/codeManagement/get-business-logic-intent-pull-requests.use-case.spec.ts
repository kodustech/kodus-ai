import { BadRequestException } from '@nestjs/common';

import { GetBusinessLogicIntentPullRequestsUseCase } from './get-business-logic-intent-pull-requests.use-case';

function build(readable: string[] | null) {
    const insights = {
        intentPullRequests: jest.fn(async () => ({
            pullRequests: [],
            total: 0,
        })),
    };
    const authorization = { getRepositoryScope: jest.fn(async () => readable) };
    const useCase = new GetBusinessLogicIntentPullRequestsUseCase(
        insights as any,
        authorization as any,
        { user: { organization: { uuid: 'org-1' } } } as any,
    );
    return { useCase, insights };
}

const query = {
    startDate: '2026-11-15',
    endDate: '2026-11-30',
    bucket: 'gaps_open',
};

describe('GetBusinessLogicIntentPullRequestsUseCase · the PRs behind a Cockpit number', () => {
    it('lists only the PRs of the repositories a repository admin may read', async () => {
        const { useCase, insights } = build(['repo-1']);

        await useCase.execute(query);

        expect(insights.intentPullRequests).toHaveBeenCalledWith(
            'org-1',
            expect.objectContaining({ repositoryIds: ['repo-1'] }),
            'gaps_open',
        );
    });

    it('lists nothing for a caller who may read no repository', async () => {
        const { useCase, insights } = build([]);

        await expect(useCase.execute(query)).resolves.toEqual({
            pullRequests: [],
            total: 0,
        });
        expect(insights.intentPullRequests).not.toHaveBeenCalled();
    });

    it('refuses a number the Cockpit does not have', async () => {
        const { useCase } = build(null);

        await expect(
            useCase.execute({ ...query, bucket: 'everything' }),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
            useCase.execute({ ...query, bucket: 'topic:secrets' }),
        ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('reads the end date as the whole day', async () => {
        const { useCase, insights } = build(null);

        await useCase.execute({ ...query, bucket: 'topic:validation' });

        const range = (insights.intentPullRequests as jest.Mock).mock
            .calls[0][1];
        expect(range.endDate.toISOString()).toBe('2026-11-30T23:59:59.999Z');
    });
});
