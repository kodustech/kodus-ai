import { Inject, Injectable, Optional } from '@nestjs/common';
import { createHash } from 'crypto';
import { BasePipelineStage } from '@libs/core/infrastructure/pipeline/abstracts/base-stage.abstract';
import { createLogger } from '@libs/core/log/logger';
import {
    OUTBOX_MESSAGE_REPOSITORY_TOKEN,
    type IOutboxMessageRepository,
} from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import { runtimeTriggerOutboxMessage } from '@libs/runtime/run';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { ValidateConfigStage } from './validate-config.stage';
import {
    customAgentCandidates,
    customAgentRiskSkipReason,
} from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-scope';

@Injectable()
export class ResolveRiskRoutingStage extends BasePipelineStage<CodeReviewPipelineContext> {
    readonly stageName = 'ResolveRiskRoutingStage';
    readonly silent = true;
    private readonly logger = createLogger(ResolveRiskRoutingStage.name);

    constructor(
        private readonly configuration: ValidateConfigStage,
        @Optional()
        @Inject(OUTBOX_MESSAGE_REPOSITORY_TOKEN)
        private readonly outbox?: Pick<IOutboxMessageRepository, 'create'>,
    ) {
        super();
    }

    protected async executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        const routed =
            context.codeReviewConfig?.riskAssessmentActive === true
                ? await this.configuration.resolveReviewRouting(context)
                : context;
        const skips = customAgentCandidates(
            routed.codeReviewConfig?.customAgents,
            routed.onlyCustomAgent,
        ).flatMap((agent) => {
            const reason = customAgentRiskSkipReason(
                agent,
                routed.riskAssessment,
                routed.onlyCustomAgent,
            );
            return reason ? [{ id: agent.id, reason }] : [];
        });

        await this.maybeTriggerRiskRuntime(routed);

        return this.updateContext(routed, (draft) => {
            draft.customAgentRiskSkips = skips;
        });
    }

    private async maybeTriggerRiskRuntime(
        context: CodeReviewPipelineContext,
    ): Promise<void> {
        if (
            !this.outbox ||
            context.codeReviewConfig?.runtimePolicy?.mode !== 'risk' ||
            context.riskAssessment?.status !== 'assessed' ||
            context.riskAssessment.riskIdentified !== true
        ) {
            return;
        }
        const organizationId = context.organizationAndTeamData?.organizationId;
        const teamId = context.organizationAndTeamData?.teamId;
        const repositoryId = context.repository?.id;
        const repositoryName = context.repository?.name;
        const prNumber = context.pullRequest?.number;
        const headSha = context.pullRequest?.head?.sha;
        if (
            !organizationId ||
            !teamId ||
            !repositoryId ||
            !repositoryName ||
            !prNumber
        ) {
            return;
        }
        const messageId = createHash('sha256')
            .update(
                `runtime:risk_found:${organizationId}:${repositoryId}:${prNumber}:${headSha ?? 'head'}`,
            )
            .digest('hex')
            .slice(0, 36);
        try {
            const message = runtimeTriggerOutboxMessage(
                {
                    organizationId,
                    teamId,
                    repository: {
                        id: repositoryId,
                        name: repositoryName,
                        ...(context.repository?.fullName
                            ? { fullName: context.repository.fullName }
                            : {}),
                    },
                    prNumber,
                    event: 'risk_found',
                    ...(headSha ? { headSha } : {}),
                    draft: context.pullRequest?.isDraft === true,
                    labels: Array.isArray(context.pullRequest?.tags)
                        ? context.pullRequest.tags
                        : [],
                    observedAt: new Date().toISOString(),
                },
                messageId,
            );
            await this.outbox.create(message);
        } catch (error) {
            this.logger.warn({
                context: ResolveRiskRoutingStage.name,
                message: 'Could not enqueue risk-triggered Proof run',
                error: error instanceof Error ? error.message : String(error),
                organizationId,
                repositoryId,
                prNumber,
            });
        }
    }
}
