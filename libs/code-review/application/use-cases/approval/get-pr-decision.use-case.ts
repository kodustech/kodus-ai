import { Inject, Injectable } from '@nestjs/common';
import {
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
    type IAutomationExecutionService,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { AutomationType } from '@libs/automation/domain/automation/enum/automation-type';
import {
    projectPrDecision,
    type PrDecisionView,
} from '@libs/code-review/domain/approval/pr-decision-view';

const RECENT_RUNS = 10;

@Injectable()
export class GetPrDecisionUseCase {
    constructor(
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly executions: IAutomationExecutionService,
    ) {}

    /**
     * The decision of the latest run that stored one, or null. A newer run that
     * stored none (skipped, failed early) must not hide the decision before it.
     */
    async execute(params: {
        organizationId: string;
        teamId: string;
        repositoryId: string;
        prNumber: number;
    }): Promise<PrDecisionView | null> {
        const { data: recent } =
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
                    take: RECENT_RUNS,
                },
            );
        const latest = recent.find(
            (run) => run.dataExecution?.approvalDecision,
        );
        return latest
            ? {
                  ...projectPrDecision(latest),
                  isLatestRun: latest.uuid === recent[0].uuid,
              }
            : null;
    }
}
