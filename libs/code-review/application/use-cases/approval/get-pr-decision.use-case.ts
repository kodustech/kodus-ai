import { Inject, Injectable } from '@nestjs/common';
import {
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
    type IAutomationExecutionService,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { AutomationType } from '@libs/automation/domain/automation/enum/automation-type';
import {
    projectPrDecision,
    type PrDecisionView,
} from '@libs/code-review/domain/approval/pr-decision-view';

/** Runs read per page, and how many pages are tried before giving up. */
const PAGE_SIZE = 10;
const MAX_PAGES = 5;
const RUNNING: readonly AutomationStatus[] = [
    AutomationStatus.PENDING,
    AutomationStatus.IN_PROGRESS,
];

@Injectable()
export class GetPrDecisionUseCase {
    constructor(
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly executions: IAutomationExecutionService,
    ) {}

    /**
     * The decision of the latest run that stored one (looking back up to 50 runs), or null. A newer run that
     * stored none (skipped, failed early) must not hide the decision before it.
     */
    async execute(params: {
        organizationId: string;
        teamId: string;
        repositoryId: string;
        prNumber: number;
    }): Promise<PrDecisionView | null> {
        let newestFinished: string | undefined;
        let reviewInProgress: boolean | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
            // A page query never counts (`total` is 0), so a short page is the end.
            const { data } =
                await this.executions.findPullRequestExecutionsByOrganizationAndTeam(
                    {
                        organizationAndTeamData: {
                            organizationId: params.organizationId,
                            teamId: params.teamId,
                        },
                        repositoryIds: [params.repositoryId],
                        automationType: AutomationType.AUTOMATION_CODE_REVIEW,
                        pullRequestNumber: params.prNumber,
                        order: 'DESC',
                        skip: page * PAGE_SIZE,
                        take: PAGE_SIZE,
                    },
                );
            for (const run of data) {
                const running = RUNNING.includes(run.status);
                if (reviewInProgress === undefined) reviewInProgress = running;
                // A review still running has not decided yet: it is not "the
                // latest review" the stored decision can be compared against.
                if (!running) newestFinished ??= run.uuid;
            }
            const found = data.find(
                (run) =>
                    !RUNNING.includes(run.status) &&
                    // The approval check's re-decision counts as a stored decision.
                    (run.dataExecution?.approvalRecheck ||
                        run.dataExecution?.approvalDecision),
            );
            if (found)
                return {
                    ...projectPrDecision(found),
                    isLatestRun: found.uuid === newestFinished,
                    reviewInProgress,
                };
            if (data.length < PAGE_SIZE) break;
        }
        return null;
    }
}
