import pLimit from 'p-limit';
import { Inject, Injectable } from '@nestjs/common';

import { IntegrationConfigKey } from '@libs/core/domain/enums';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { createLogger } from '@libs/core/log/logger';
import { answersForRepository } from '@libs/platformData/domain/pullRequests/provider-repository-match';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { PullRequest } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { Repositories } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositories.type';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import {
    IPullRequestsRepository,
    OpenPullRequestToReconcile,
    PULL_REQUESTS_REPOSITORY_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.repository';

/** A PR stored open is asked about again after this long. */
export const PULL_REQUEST_STATE_RECHECK_MS = 6 * 60 * 60 * 1000;

/** Provider calls in flight for one team. */
const PROVIDER_CONCURRENCY = 4;

export type ReconcileOutcome = {
    checked: number;
    closed: number;
    merged: number;
    unreachable: number;
    /** The provider answered with a state the adapter did not map. */
    unknown: number;
    /** The answer was about another repository: nothing was stored. */
    mismatched: number;
};

/**
 * The terminal state the provider reports for a PR, or null while it is
 * still open or the answer says nothing (`ALL` = a state the adapter did not
 * map).
 */
export function terminalStateOf(
    remote: Pick<PullRequest, 'state' | 'merged_at' | 'closed_at'>,
    now: Date,
): { merged: boolean; closedAt: string } | null {
    const mergedAt = remote.merged_at || '';
    const merged = remote.state === PullRequestState.MERGED || !!mergedAt;
    const closed = merged || remote.state === PullRequestState.CLOSED;
    if (!closed) {
        return null;
    }
    return {
        merged,
        closedAt: remote.closed_at || mergedAt || now.toISOString(),
    };
}

/**
 * Brings PRs stored open in line with their provider. The webhook is the only
 * other writer of a PR's state: when the close or merge event is lost (not
 * delivered, dropped by a failed save), the PR stays open here for good.
 *
 * Only open → closed/merged. A PR stored closed is never reopened from here,
 * and the write matches open only, so a webhook that stored the close first
 * wins.
 */
@Injectable()
export class ReconcilePullRequestStateUseCase {
    private readonly logger = createLogger(
        ReconcilePullRequestStateUseCase.name,
    );

    constructor(
        @Inject(PULL_REQUESTS_REPOSITORY_TOKEN)
        private readonly pullRequestsRepository: IPullRequestsRepository,

        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,

        private readonly codeManagementService: CodeManagementService,
    ) {}

    async execute(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        limit: number;
        now?: Date;
        shouldStop?: () => boolean;
    }): Promise<ReconcileOutcome> {
        const { organizationAndTeamData, limit } = params;
        const now = params.now ?? new Date();
        const outcome: ReconcileOutcome = {
            checked: 0,
            closed: 0,
            merged: 0,
            unreachable: 0,
            unknown: 0,
            mismatched: 0,
        };

        const repositories =
            (await this.integrationConfigService.findIntegrationConfigFormatted<
                Repositories[]
            >(IntegrationConfigKey.REPOSITORIES, organizationAndTeamData)) ??
            [];
        const repositoryById = new Map(
            repositories
                .filter((repository) => repository?.id != null)
                .map((repository) => [String(repository.id), repository]),
        );
        if (!repositoryById.size) {
            return outcome;
        }

        const candidates =
            await this.pullRequestsRepository.findOpenPullRequestsToReconcile(
                organizationAndTeamData.organizationId,
                [...repositoryById.keys()],
                new Date(now.getTime() - PULL_REQUEST_STATE_RECHECK_MS),
                limit,
            );
        if (!candidates.length) {
            return outcome;
        }

        // Checked, whatever the answer: a PR the provider cannot answer for
        // (deleted repository, revoked access) waits its turn again instead of
        // taking the head of every run.
        const checkedByRepository = new Map<string, number[]>();
        const providerLimit = pLimit(PROVIDER_CONCURRENCY);

        await Promise.all(
            candidates.map((candidate) =>
                providerLimit(async () => {
                    if (params.shouldStop?.()) {
                        return;
                    }
                    const closedNow = await this.reconcileOne(
                        organizationAndTeamData,
                        repositoryById.get(candidate.repositoryId)!,
                        candidate,
                        now,
                        outcome,
                    );
                    if (!closedNow) {
                        const numbers =
                            checkedByRepository.get(candidate.repositoryId) ??
                            [];
                        numbers.push(candidate.number);
                        checkedByRepository.set(
                            candidate.repositoryId,
                            numbers,
                        );
                    }
                }),
            ),
        );

        for (const [repositoryId, numbers] of checkedByRepository) {
            await this.pullRequestsRepository.markPullRequestStateChecked(
                organizationAndTeamData.organizationId,
                repositoryId,
                numbers,
                now,
            );
        }

        return outcome;
    }

    /** True when it stored a close (which also records the check). */
    private async reconcileOne(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: Repositories,
        candidate: OpenPullRequestToReconcile,
        now: Date,
        outcome: ReconcileOutcome,
    ): Promise<boolean> {
        outcome.checked += 1;

        let remote: PullRequest | null = null;
        try {
            remote = await this.codeManagementService.getPullRequest({
                organizationAndTeamData,
                repository,
                prNumber: candidate.number,
                stateOnly: true,
            });
        } catch (error) {
            this.logger.warn({
                message: 'Could not read pull request state from provider',
                context: ReconcilePullRequestStateUseCase.name,
                error: error instanceof Error ? error : undefined,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: candidate.repositoryId,
                    prNumber: candidate.number,
                },
            });
        }

        if (!remote) {
            outcome.unreachable += 1;
            return false;
        }

        if (!answersForRepository(remote, candidate.repositoryId)) {
            outcome.mismatched += 1;
            this.logger.warn({
                message:
                    'Provider answered about another repository; pull request state left as stored',
                context: ReconcilePullRequestStateUseCase.name,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: candidate.repositoryId,
                    answeredRepositoryId: remote.base?.repo?.id,
                    prNumber: candidate.number,
                },
            });
            return false;
        }

        const terminal = terminalStateOf(remote, now);
        if (!terminal) {
            if (remote.state !== PullRequestState.OPENED) {
                // Not an open answer either: counted apart, never as open.
                outcome.unknown += 1;
                this.logger.warn({
                    message:
                        'Provider answered a pull request state that is not mapped',
                    context: ReconcilePullRequestStateUseCase.name,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId: candidate.repositoryId,
                        prNumber: candidate.number,
                        state: remote.state,
                    },
                });
            }
            return false;
        }

        const stored =
            await this.pullRequestsRepository.closeReconciledPullRequest(
                organizationAndTeamData.organizationId,
                candidate.repositoryId,
                candidate.number,
                {
                    ...terminal,
                    checkedAt: now,
                    observedUpdatedAt: candidate.observedUpdatedAt,
                },
            );
        if (!stored) {
            // A webhook stored a close, a reopen or another change in
            // between: the next run reads it again.
            return false;
        }

        outcome.closed += 1;
        if (terminal.merged) {
            outcome.merged += 1;
        }

        this.logger.log({
            message: 'Pull request stored open was closed on the provider',
            context: ReconcilePullRequestStateUseCase.name,
            metadata: {
                organizationAndTeamData,
                repositoryId: candidate.repositoryId,
                prNumber: candidate.number,
                merged: terminal.merged,
                closedAt: terminal.closedAt,
            },
        });
        return true;
    }
}
