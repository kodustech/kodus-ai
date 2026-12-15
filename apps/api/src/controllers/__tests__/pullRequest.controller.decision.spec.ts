import { PullRequestController } from '../pullRequest.controller';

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
            'run-1',
        );

        expect(execute).toHaveBeenCalledWith({
            organizationId: 'org',
            teamId: 'team',
            repositoryId: 'repo',
            repositoryName: 'web',
            prNumber: 7,
            executionId: 'run-1',
        });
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

        for (const [call] of execute.mock.calls) {
            expect(call.executionId).toBeUndefined();
        }
    });
});
