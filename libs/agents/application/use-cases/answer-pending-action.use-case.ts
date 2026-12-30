import { GoneException, Inject, Injectable } from '@nestjs/common';

import type { ConversationStore } from '@libs/agent-harness/domain/contracts';
import { createLogger } from '@libs/core/log/logger';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';

import { CONVERSATION_STORE_TOKEN } from '../../infrastructure/persistence/mongo-conversation-store';
import {
    PendingAction,
    PendingActionOwner,
    PendingActionRepository,
} from '../../infrastructure/persistence/pending-action.repository';
import {
    callAsMember,
    MemberSession,
    OperationResult,
} from '../../infrastructure/services/agents/operations/member-api.client';

export interface AnswerPendingActionInput {
    id: string;
    answer: 'confirm' | 'cancel';
    owner: PendingActionOwner;
    session: MemberSession;
}

export interface AnswerPendingActionResult {
    title: string;
    status: 'done' | 'failed' | 'cancelled';
    /** What the API answered, when the change ran. */
    result?: unknown;
}

/**
 * The member's answer to a change Kody proposed. A confirmed one runs exactly
 * as it was shown, once, with the session of the member confirming it, so a
 * role that changed since then is the one that counts.
 */
@Injectable()
export class AnswerPendingActionUseCase implements IUseCase {
    private readonly logger = createLogger(AnswerPendingActionUseCase.name);

    constructor(
        private readonly pendingActions: PendingActionRepository,
        @Inject(CONVERSATION_STORE_TOKEN)
        private readonly conversations: ConversationStore,
    ) {}

    async execute(
        input: AnswerPendingActionInput,
    ): Promise<AnswerPendingActionResult> {
        const { id, answer, owner, session } = input;
        const action = await this.pendingActions.claim(
            owner,
            id,
            answer === 'confirm' ? 'running' : 'cancelled',
        );
        if (!action) {
            throw new GoneException(
                'This action was already answered, expired, or was proposed to someone else',
            );
        }

        let outcome: AnswerPendingActionResult;
        if (answer === 'cancel') {
            outcome = { title: action.title, status: 'cancelled' };
        } else {
            const response = await this.run(action.request, session);
            const status = response.ok ? 'done' : 'failed';
            await this.recordOutcome(id, status, owner);
            outcome = { title: action.title, status, result: response.data };
        }

        this.logger.log({
            message: `Conversation action ${outcome.status}: ${action.request.operationId}`,
            context: AnswerPendingActionUseCase.name,
            metadata: { ...owner, actionId: id, threadId: action.threadId },
        });
        await this.tellThread(action, answer, outcome.status, owner);
        return outcome;
    }

    /** The change already ran: not recording it must not hide how it ended. */
    private async recordOutcome(
        id: string,
        status: 'done' | 'failed',
        owner: PendingActionOwner,
    ): Promise<void> {
        try {
            await this.pendingActions.finish(id, status);
        } catch (error) {
            this.logger.warn({
                message: 'Could not record the outcome of an action',
                context: AnswerPendingActionUseCase.name,
                error,
                metadata: { ...owner, actionId: id },
            });
        }
    }

    /**
     * The next message in the thread has to know how this one ended. The
     * change already ran by now, so failing to note it is not its failure.
     */
    private async tellThread(
        action: PendingAction,
        answer: AnswerPendingActionInput['answer'],
        status: AnswerPendingActionResult['status'],
        owner: PendingActionOwner,
    ): Promise<void> {
        try {
            await this.conversations.append(
                action.threadId,
                [
                    {
                        role: 'user',
                        content: `[${answer === 'confirm' ? 'Confirmed' : 'Cancelled'}: ${action.title}. Outcome: ${status}]`,
                    },
                ],
                { organizationId: owner.organizationId, teamId: action.teamId },
            );
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not note the outcome of an action in its thread',
                context: AnswerPendingActionUseCase.name,
                error,
                metadata: { ...owner, threadId: action.threadId },
            });
        }
    }

    /** No answer from the API is a failure to report, not one to throw. */
    private async run(
        request: Parameters<typeof callAsMember>[0],
        session: MemberSession,
    ): Promise<OperationResult> {
        try {
            return await callAsMember(request, session);
        } catch (error) {
            this.logger.error({
                message: `Conversation action got no answer: ${request.operationId}`,
                context: AnswerPendingActionUseCase.name,
                error,
            });
            return {
                ok: false,
                status: 0,
                data: 'Kodus did not answer in time. Check whether the change was made before trying again.',
            };
        }
    }
}
