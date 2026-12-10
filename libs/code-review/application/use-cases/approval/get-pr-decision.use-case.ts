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

/** Runs read per page, and how many pages are tried before giving up. */
const PAGE_SIZE = 10;
const MAX_PAGES = 5;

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
        let newest: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
            const { data, total } =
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
            newest ??= data[0]?.uuid;
            const found = data.find(
                (run) => run.dataExecution?.approvalDecision,
            );
            if (found)
                return {
                    ...projectPrDecision(found),
                    isLatestRun: found.uuid === newest,
                };
            if (data.length < PAGE_SIZE || (page + 1) * PAGE_SIZE >= total)
                break;
        }
        return null;
    }
}
