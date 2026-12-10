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

@Injectable()
export class GetPrDecisionUseCase {
    constructor(
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly executions: IAutomationExecutionService,
    ) {}

    /** The latest code review run's decision for one PR, or null when it has none. */
    async execute(params: {
        organizationId: string;
        teamId?: string;
        repositoryId: string;
        prNumber: number;
    }): Promise<PrDecisionView | null> {
        const {
            data: [latest],
        } =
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
                    take: 1,
                },
            );
        return latest ? projectPrDecision(latest) : null;
    }
}
