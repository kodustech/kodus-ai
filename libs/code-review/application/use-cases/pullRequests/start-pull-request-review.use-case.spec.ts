import {
    BadGatewayException,
    ConflictException,
    NotFoundException,
} from '@nestjs/common';

import { StartPullRequestReviewUseCase } from './start-pull-request-review.use-case';

const params = {
    organizationId: 'org-1',
    teamId: 'team-1',
    repositoryId: '10',
    prNumber: 7,
};

function setup(
    over: {
        pullRequest?: unknown;
        comment?: unknown;
        platform?: string;
        botUsername?: string;
    } = {},
) {
    const code = {
        getPullRequest: jest
            .fn()
            .mockResolvedValue(
                'pullRequest' in over ? over.pullRequest : { state: 'open' },
            ),
        createSingleIssueComment: jest
            .fn()
            .mockResolvedValue('comment' in over ? over.comment : { id: 1 }),
    };
    const configs = {
        findAllOfTeamByConfigKey: jest.fn().mockResolvedValue([
            {
                configValue: [{ id: 10, name: 'api', selected: true }],
                integration: { uuid: 'int-1' },
            },
        ]),
    };
    const integrations = {
        findById: jest
            .fn()
            .mockResolvedValue({ platform: over.platform ?? 'GITHUB' }),
        getPlatformAuthDetails: jest
            .fn()
            .mockResolvedValue({ botUsername: over.botUsername }),
    };
    const useCase = new StartPullRequestReviewUseCase(
        code as any,
        configs as any,
        integrations as any,
    );
    return { code, useCase };
}

describe('StartPullRequestReviewUseCase', () => {
    it.each([
        [{}, '@kody start-review'],
        [{ platform: 'GITLAB' }, '@kody start-review'],
        [
            { platform: 'GITLAB', botUsername: 'reviewer' },
            '@reviewer start-review',
        ],
    ])('comments only the command (%#)', async (over, body) => {
        const { useCase, code } = setup(over);
        await expect(useCase.execute(params)).resolves.toEqual({
            requested: true,
        });
        expect(code.createSingleIssueComment).toHaveBeenCalledWith(
            expect.objectContaining({
                body,
                prNumber: 7,
                repository: { id: '10', name: 'api' },
                organizationAndTeamData: expect.objectContaining({
                    integrationId: 'int-1',
                }),
            }),
        );
    });

    it.each([
        [{ pullRequest: null }, params, NotFoundException],
        [{ pullRequest: { state: 'closed' } }, params, ConflictException],
        [{ pullRequest: { state: 'merged' } }, params, ConflictException],
        [{}, { ...params, repositoryId: '99' }, NotFoundException],
    ])('comments nothing when it cannot start (%#)', async (over, p, error) => {
        const { useCase, code } = setup(over);
        await expect(useCase.execute(p)).rejects.toBeInstanceOf(error);
        expect(code.createSingleIssueComment).not.toHaveBeenCalled();
    });

    it('does not say it started when the host refused the comment', async () => {
        const { useCase } = setup({ comment: null });
        await expect(useCase.execute(params)).rejects.toBeInstanceOf(
            BadGatewayException,
        );
    });
});
