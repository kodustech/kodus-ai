import { Inject, Injectable } from '@nestjs/common';
import { reviewedCommitIn } from '@libs/code-review/utils/reviewed-commit';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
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
/** The live head is a nicety: wait this long for the provider, then go without. */
const HEAD_LOOKUP_MS = 3000;
/**
 * The card polls every 30s per open tab, on the credential reviews and
 * approvals use. One lookup per PR serves every poll and tab for this long.
 */
const HEAD_CACHE_MS = 60_000;
const HEAD_CACHE_MAX = 500;
const RUNNING: readonly AutomationStatus[] = [
    AutomationStatus.PENDING,
    AutomationStatus.IN_PROGRESS,
];

@Injectable()
export class GetPrDecisionUseCase {
    private readonly heads = new Map<
        string,
        { at: number; head: Promise<string | undefined> }
    >();

    constructor(
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly executions: IAutomationExecutionService,
        private readonly codeManagementService: CodeManagementService,
    ) {}

    /**
     * The decision of the latest run that stored one (looking back up to 50 runs), or null. A newer run that
     * stored none (skipped, failed early) must not hide the decision before it.
     */
    async execute(params: {
        organizationId: string;
        teamId: string;
        repositoryId: string;
        repositoryName?: string;
        prNumber: number;
    }): Promise<PrDecisionView | null> {
        let newestFinished: string | undefined;
        let reviewInProgress: boolean | undefined;
        let found: any;
        let reviewed: any;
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
            for (const run of data) {
                if (RUNNING.includes(run.status)) continue;
                const stored = run.dataExecution;
                // The approval check's re-decision counts as a stored decision.
                if (
                    !found &&
                    (stored?.approvalRecheck || stored?.approvalDecision)
                )
                    found = run;
                // A run holding only a re-check (a skipped one) has no review
                // of its own: the details come from the review behind it.
                if (found && stored?.approvalDecision) {
                    reviewed = run;
                    break;
                }
            }
            if (reviewed) break;
            if (data.length < PAGE_SIZE) break;
        }
        if (!found) return null;

        const own = projectPrDecision(found);
        const behind =
            reviewed && reviewed !== found
                ? projectPrDecision(reviewed)
                : undefined;
        const view: PrDecisionView = behind
            ? {
                  ...own,
                  policies: own.policies.length
                      ? own.policies
                      : behind.policies,
                  risk: own.risk ?? behind.risk,
                  reviewedHeadSha:
                      own.reviewedHeadSha ?? behind.reviewedHeadSha,
                  reviewedAt: behind.reviewedAt ?? own.reviewedAt,
              }
            : own;
        const live = view.reviewedHeadSha
            ? await this.currentHeadSha(
                  params,
                  view.reviewedAt ? Date.parse(view.reviewedAt) : 0,
              )
            : undefined;
        return {
            ...view,
            // Only a head that really differs: Bitbucket's webhook
            // sha is a 12-character prefix of the provider's full one.
            currentHeadSha:
                live && !reviewedCommitIn([{ sha: live }], view.reviewedHeadSha)
                    ? live
                    : undefined,
            isLatestRun: found.uuid === newestFinished,
            reviewInProgress,
        };
    }

    /**
     * The PR's head from the Git provider, so a decision made for an older
     * commit shows right after a push, before the stored snapshot catches up.
     * Unknown (undefined) when the repository name is missing, the call fails
     * or is slow: the card then says nothing rather than guess.
     */
    private currentHeadSha(
        params: {
            organizationId: string;
            teamId: string;
            repositoryId: string;
            repositoryName?: string;
            prNumber: number;
        },
        decidedAt: number,
    ): Promise<string | undefined> {
        if (!params.repositoryName) return Promise.resolve(undefined);
        const key = `${params.organizationId}:${params.repositoryId}:${params.prNumber}`;
        const now = Date.now();
        const cached = this.heads.get(key);
        // A decision stored after the cached read may be for a push the read
        // predates: the note would read backwards, so read again.
        if (
            cached &&
            now - cached.at < HEAD_CACHE_MS &&
            !(decidedAt > cached.at)
        )
            return cached.head;
        if (this.heads.size >= HEAD_CACHE_MAX)
            for (const [k, v] of this.heads)
                if (now - v.at >= HEAD_CACHE_MS) this.heads.delete(k);
        const head = this.readHead(params);
        this.heads.set(key, { at: now, head });
        return head;
    }

    private async readHead(params: {
        organizationId: string;
        teamId: string;
        repositoryId: string;
        repositoryName?: string;
        prNumber: number;
    }): Promise<string | undefined> {
        if (!params.repositoryName) return undefined;
        let timer: NodeJS.Timeout | undefined;
        try {
            const pullRequest = await Promise.race([
                this.codeManagementService.getPullRequest({
                    organizationAndTeamData: {
                        organizationId: params.organizationId,
                        teamId: params.teamId,
                    },
                    repository: {
                        id: params.repositoryId,
                        name: params.repositoryName,
                    },
                    prNumber: params.prNumber,
                }),
                new Promise<null>((resolve) => {
                    timer = setTimeout(() => resolve(null), HEAD_LOOKUP_MS);
                }),
            ]);
            const sha = pullRequest?.head?.sha;
            return typeof sha === 'string' && sha ? sha : undefined;
        } catch {
            return undefined;
        } finally {
            clearTimeout(timer);
        }
    }
}
