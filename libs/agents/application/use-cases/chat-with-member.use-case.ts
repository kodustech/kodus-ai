import { isDeepStrictEqual } from 'node:util';

import { Injectable } from '@nestjs/common';

import type { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { redactKeys } from '@libs/llm/review-error-diagnostics';

import {
    PendingAction,
    PendingActionRepository,
} from '../../infrastructure/persistence/pending-action.repository';
import {
    callAsMember,
    MemberSession,
} from '../../infrastructure/services/agents/operations/member-api.client';
import {
    fieldsOf,
    OperationRequest,
    RequestField,
} from '../../infrastructure/services/agents/operations/operation-request';
import { OperationCatalogService } from '../../infrastructure/services/agents/operations/operation-catalog.service';
import {
    buildOperationTools,
    type ConversationNotice,
    operationsGuidance,
} from '../../infrastructure/services/agents/operations/operation-tools';
import { ConversationAgentUseCase } from './conversation-agent.use-case';

export interface ChatWithMemberInput {
    message: string;
    userId: string;
    organizationAndTeamData: OrganizationAndTeamData;
    /** The conversation the message belongs to. */
    threadId: string;
    /** Where it is held: `web`, `slack`, `discord`. */
    channel: string;
    /** The channel it is held in, where `channel` has several. */
    chatChannelId?: string;
    /** The notice of Kody they are answering. */
    notice?: ConversationNotice;
    session: MemberSession;
}

/** A proposed change, as whoever shows the conversation presents it. */
export interface ProposedAction {
    id: string;
    title: string;
    /** The call that runs on confirmation, written by the server. */
    detail: string;
    /** What that call carries, to be shown to a person. */
    fields: RequestField[];
    expiresAt: Date;
}

export interface ChatWithMemberResult {
    reply: string;
    actions: ProposedAction[];
}

/**
 * A member's message to Kody outside any pull request. Kody reads with their
 * session and proposes changes; only they can confirm one
 * (`AnswerPendingActionUseCase`).
 */
@Injectable()
export class ChatWithMemberUseCase implements IUseCase {
    constructor(
        private readonly agent: ConversationAgentUseCase,
        private readonly catalog: OperationCatalogService,
        private readonly pendingActions: PendingActionRepository,
    ) {}

    async execute(input: ChatWithMemberInput): Promise<ChatWithMemberResult> {
        const { organizationAndTeamData, threadId, userId, session } = input;
        const owner = {
            organizationId: organizationAndTeamData.organizationId,
            userId,
        };
        const waiting = await this.pendingActions.listPending(owner, threadId);
        const withdraw = async (id: string) =>
            Boolean(await this.pendingActions.claim(owner, id, 'cancelled'));
        const asked: OperationRequest[] = [];
        const proposed: ProposedAction[] = [];

        const tools = buildOperationTools({
            operations: this.catalog.list(),
            read: (request) => callAsMember(request, session),
            propose: async (operation, request) => {
                // The same call twice in a turn is one question, also when
                // both arrive in the same step.
                if (asked.some((r) => isDeepStrictEqual(r, request))) return;
                asked.push(request);
                try {
                    // Asked again, it is shown again: only the new one counts,
                    // or confirming both would run it twice.
                    for (const { id, request: before } of waiting) {
                        if (isDeepStrictEqual(before, request)) {
                            await withdraw(id);
                        }
                    }
                    const action = await this.pendingActions.create(owner, {
                        title: operation.summary,
                        request,
                        threadId,
                        teamId: organizationAndTeamData.teamId,
                    });
                    proposed.push(
                        present(action, fieldsOf(operation, request)),
                    );
                } catch (error) {
                    // Not kept, so asking again is not a repeat.
                    asked.splice(asked.indexOf(request), 1);
                    throw error;
                }
            },
            waiting,
            withdraw: async (ids) =>
                (await Promise.all(ids.map(withdraw))).every(Boolean),
        });

        const reply: string = await this.agent.execute({
            // Kept in the thread and sent to the model: a key pasted by
            // mistake goes to neither.
            prompt: redactKeys(input.message),
            organizationAndTeamData,
            thread: { id: threadId, metadata: { channel: input.channel } },
            memberOperations: {
                tools,
                guidance: operationsGuidance(waiting, {
                    platform: input.channel,
                    channelId: input.chatChannelId,
                    notice: input.notice,
                }),
            },
        });

        return { reply, actions: proposed };
    }
}

function present(
    action: PendingAction,
    fields: RequestField[],
): ProposedAction {
    const { method, url, body } = action.request;
    return {
        id: action.id,
        title: action.title,
        detail: [
            `${method} ${url}`,
            ...(body === undefined ? [] : [JSON.stringify(body, null, 2)]),
        ].join('\n'),
        fields,
        expiresAt: action.expiresAt,
    };
}
