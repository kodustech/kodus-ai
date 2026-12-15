import { BadRequestException } from '@nestjs/common';

import { PullRequestController } from '../pullRequest.controller';

const RUN = '0d1cac24-e1d4-4e20-8458-fc73dfe6550d';

describe('PullRequestController — GET /pull-requests/decision', () => {
    const build = () => {
        const execute = jest.fn().mockResolvedValue(null);
        const controller = Object.create(PullRequestController.prototype);
        Object.assign(controller, {
            request: { user: { organization: { uuid: 'org' } } },
            getPrDecisionUseCase: { execute },
        });
        return { controller, execute };
    };

    it("asks for one run's decision when an executionId is given", async () => {
        const { controller, execute } = build();

        await controller.getPullRequestDecision(
            'repo',
            '7',
            'team',
            'web',
            RUN,
        );

        expect(execute).toHaveBeenCalledWith({
            organizationId: 'org',
            teamId: 'team',
            repositoryId: 'repo',
            repositoryName: 'web',
            prNumber: 7,
            executionId: RUN,
        });
    });

    it('rejects an executionId that is not a UUID, before any lookup', async () => {
        const { controller, execute } = build();

        await expect(
            controller.getPullRequestDecision(
                'repo',
                '7',
                'team',
                undefined,
                'not-a-uuid',
            ),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(execute).not.toHaveBeenCalled();
    });

    it('asks for the latest decision without one, or with an empty one', async () => {
        const { controller, execute } = build();

        await controller.getPullRequestDecision('repo', '7', 'team');
        await controller.getPullRequestDecision(
            'repo',
            '7',
            'team',
            undefined,
            '',
        );

        const latest = {
            organizationId: 'org',
            teamId: 'team',
            repositoryId: 'repo',
            repositoryName: undefined,
            prNumber: 7,
            executionId: undefined,
        };
        expect(execute).toHaveBeenCalledTimes(2);
        expect(execute).toHaveBeenNthCalledWith(1, latest);
        expect(execute).toHaveBeenNthCalledWith(2, latest);
    });
});
