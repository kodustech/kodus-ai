import { PullRequestApprovalCheckService } from '@libs/code-review/infrastructure/approval/pull-request-approval-check.service';
import { GatedCron } from '@libs/core/infrastructure/services/cron-run-gate';
import { Injectable } from '@nestjs/common';

const API_CRON_CHECK_IF_PR_SHOULD_BE_APPROVED =
    process.env.API_CRON_CHECK_IF_PR_SHOULD_BE_APPROVED;

/**
 * The approval check's fallback pass. Webhook events re-check a single PR as
 * they arrive (worker); this pass catches what no event reported.
 */
@Injectable()
export class CheckIfPRCanBeApprovedCronProvider {
    constructor(
        private readonly approvalCheck: PullRequestApprovalCheckService,
    ) {}

    @GatedCron(API_CRON_CHECK_IF_PR_SHOULD_BE_APPROVED, {
        name: 'CHECK IF PR SHOULD BE APPROVED',
        timeZone: 'America/Sao_Paulo',
        waitForCompletion: true,
    })
    async handleCron() {
        await this.approvalCheck.runAll();
    }
}
