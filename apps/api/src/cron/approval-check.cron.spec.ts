import { PullRequestApprovalCheckService } from '@libs/code-review/infrastructure/approval/pull-request-approval-check.service';

import { CheckIfPRCanBeApprovedCronProvider } from './approval-check.cron';

describe('CheckIfPRCanBeApprovedCronProvider', () => {
    it('runs one approval pass over every eligible PR on each tick', async () => {
        const approvalCheck = {
            runAll: jest.fn().mockResolvedValue(undefined),
        } as unknown as PullRequestApprovalCheckService;

        await new CheckIfPRCanBeApprovedCronProvider(
            approvalCheck,
        ).handleCron();

        expect(approvalCheck.runAll).toHaveBeenCalledTimes(1);
    });
});
