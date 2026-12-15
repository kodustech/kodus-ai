import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';

import { CODE_REVIEW_FEEDBACK_SERVICE_TOKEN } from '@libs/code-review/domain/codeReviewFeedback/contracts/codeReviewFeedback.service.contract';
import {
    ReactionSyncAbortedError,
    ReactionSyncDeadlineError,
} from '@libs/code-review/domain/codeReviewFeedback/errors/reaction-sync-aborted.error';
import { ICollectedReaction } from '@libs/code-review/domain/codeReviewFeedback/interfaces/codeReviewFeedback.interface';
import { CodeReviewFeedbackService } from '@libs/code-review/infrastructure/adapters/services/codeReviewFeedback.service';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

import { GetReactionsUseCase } from './get-reactions.use-case';

@Injectable()
export class SaveCodeReviewFeedbackUseCase implements IUseCase {
    private readonly logger = createLogger(SaveCodeReviewFeedbackUseCase.name);
    constructor(
        @Inject(CODE_REVIEW_FEEDBACK_SERVICE_TOKEN)
        private readonly codeReviewFeedbackService: CodeReviewFeedbackService,
        private readonly getReactionsUseCase: GetReactionsUseCase,
    ) {}

    /**
     * Returns the reactions actually written this run — new ones plus the ones
     * whose counts moved. The consumer ignores the value; it is here for tests
     * and for reading the logs alongside it.
     */
    async execute(
        payload: {
            organizationId: string;
            teamId: string;
            automationExecutionsPRs: number[];
            /** Absent on messages published before it existed. */
            pullRequestRefs?: Array<{ repositoryId: string; number: number }>;
        },
        deadline?: number,
    ): Promise<ICollectedReaction[]> {
        try {
            let reactions: ICollectedReaction[];
            let abortedError:
                | ReactionSyncAbortedError
                | ReactionSyncDeadlineError
                | undefined;

            try {
                reactions = await this.getReactions(
                    {
                        organizationId: payload.organizationId,
                        teamId: payload.teamId,
                    },
                    payload.automationExecutionsPRs,
                    payload.pullRequestRefs,
                    deadline,
                );
            } catch (error) {
                if (
                    !(error instanceof ReactionSyncAbortedError) &&
                    !(error instanceof ReactionSyncDeadlineError)
                ) {
                    throw error;
                }
                // Salva o que deu tempo de coletar e só então propaga, para o
                // handler reagendar a mensagem sem que a corrida perca tudo.
                reactions = error.partialReactions;
                abortedError = error;
            }

            // Compare just this batch using the organization/suggestion index.
            const existingFeedbacks =
                await this.codeReviewFeedbackService.findReactionCounts(
                    payload.organizationId,
                    [...new Set(reactions.map((r) => r.suggestionId))],
                );
            const storedReactions = new Map(
                existingFeedbacks.map((feedback) => [
                    feedback.suggestionId,
                    feedback.reactions,
                ]),
            );

            // O upsert por si só seria idempotente, mas reescrever documento
            // inalterado mexe no updatedAt — que é o cursor de watermark da
            // ingestão de analytics. Escrever só o que mudou evita reingestão
            // diária da organização inteira.
            const changedReactions = reactions.filter((reaction) =>
                this.hasChanged(
                    reaction,
                    storedReactions.get(reaction.suggestionId),
                ),
            );

            this.logger.debug({
                message: 'Reaction sync diff',
                context: SaveCodeReviewFeedbackUseCase.name,
                metadata: {
                    organizationId: payload.organizationId,
                    teamId: payload.teamId,
                    totalReactions: reactions.length,
                    storedReactions: storedReactions.size,
                    changedReactions: changedReactions.length,
                    unchangedReactions:
                        reactions.length - changedReactions.length,
                    aborted: !!abortedError,
                },
            });

            if (changedReactions.length > 0) {
                try {
                    const written =
                        await this.codeReviewFeedbackService.bulkUpsertReactions(
                            changedReactions,
                        );

                    this.logger.log({
                        message: 'Reactions written',
                        context: SaveCodeReviewFeedbackUseCase.name,
                        metadata: {
                            organizationId: payload.organizationId,
                            teamId: payload.teamId,
                            attempted: changedReactions.length,
                            // Diverges from `attempted` when a document was
                            // already identical in Mongo despite differing from
                            // what we read — i.e. another run wrote it between
                            // our read and this write.
                            written,
                        },
                    });
                } catch (writeError) {
                    // A failed partial-persist must not cost us the abort
                    // classification: without it the message is rescheduled on
                    // the generic backoff curve and retries straight back into
                    // a bucket that is still exhausted. The write failure is
                    // already logged in detail by the repository.
                    if (abortedError instanceof ReactionSyncAbortedError) {
                        this.logger.error({
                            message:
                                'Failed to persist partial reactions after an incomplete sync',
                            context: SaveCodeReviewFeedbackUseCase.name,
                            error: writeError,
                            metadata: {
                                organizationId: payload.organizationId,
                                teamId: payload.teamId,
                                attempted: changedReactions.length,
                            },
                        });
                        // A failed write must replay the original payload.
                        abortedError.unreadRefs = [];
                        throw abortedError;
                    }

                    throw writeError;
                }
            }

            if (abortedError) {
                throw abortedError;
            }

            return changedReactions;
        } catch (error) {
            this.logger.error({
                message: 'Error save code review feedback',
                context: SaveCodeReviewFeedbackUseCase.name,
                error,
                metadata: { payload },
            });
            throw error;
        }
    }

    private async getReactions(
        organizationAndTeamData: OrganizationAndTeamData,
        automationExecutionsPRs: number[],
        pullRequestRefs?: Array<{ repositoryId: string; number: number }>,
        deadline?: number,
    ): Promise<ICollectedReaction[]> {
        return this.getReactionsUseCase.execute(
            organizationAndTeamData,
            automationExecutionsPRs,
            pullRequestRefs,
            deadline,
        );
    }

    private hasChanged(
        reaction: ICollectedReaction,
        stored: ICollectedReaction['reactions'] | undefined,
    ): boolean {
        if (!stored) {
            return !!(
                reaction.reactions?.thumbsUp || reaction.reactions?.thumbsDown
            );
        }

        return (
            stored.thumbsUp !== reaction.reactions?.thumbsUp ||
            stored.thumbsDown !== reaction.reactions?.thumbsDown
        );
    }
}
