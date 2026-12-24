import { createHash } from 'node:crypto';

import { GoneException, Inject, Injectable } from '@nestjs/common';

import { AnswerPendingActionUseCase } from '@libs/agents/application/use-cases/answer-pending-action.use-case';
import { ChatWithMemberUseCase } from '@libs/agents/application/use-cases/chat-with-member.use-case';
import type { MemberSession } from '@libs/agents/infrastructure/services/agents/operations/member-api.client';
import { createThreadId } from '@libs/common/utils/thread-id';
import {
    AUTH_SERVICE_TOKEN,
    IAuthService,
} from '@libs/identity/domain/auth/contracts/auth.service.contracts';

import type {
    ChatAnswerOutcome,
    ChatIdentity,
    IncomingChatAnswer,
    IncomingChatMessage,
    OutgoingChatMessage,
} from './chat-channels.types';
import { DiscordApp } from './discord/discord-app';
import { ChatChannelsRepository } from './persistence/chat-channels.repository';

interface LinkedMember {
    userId: string;
    organizationId: string;
    teamId: string;
    session: MemberSession;
}

/**
 * A conversation with Kody from any chat platform. Knows nothing of how a
 * platform delivers or draws a message; it decides who is talking, and lets
 * them do what they can do in Kodus.
 */
@Injectable()
export class ChatConversationService {
    constructor(
        private readonly repository: ChatChannelsRepository,
        private readonly discord: DiscordApp,
        private readonly chatWithMember: ChatWithMemberUseCase,
        private readonly answerPendingAction: AnswerPendingActionUseCase,
        @Inject(AUTH_SERVICE_TOKEN)
        private readonly auth: IAuthService,
    ) {}

    async reply(message: IncomingChatMessage): Promise<OutgoingChatMessage[]> {
        const { from, text, threadId } = message;

        const member = await this.memberFor(from);
        if ('missing' in member) return [this.wayIn(member.missing, from)];

        const { reply, actions } = await this.chatWithMember.execute({
            message: text,
            userId: member.userId,
            organizationAndTeamData: {
                organizationId: member.organizationId,
                teamId: member.teamId,
            },
            // One conversation per person in a thread: what Kody read with
            // one member's access is not there to be asked for by another.
            threadId: createThreadId(
                {
                    organizationId: member.organizationId,
                    teamId: member.teamId,
                    userId: member.userId,
                    conversationId: threadId,
                },
                { prefix: 'MBR' },
            ).id,
            channel: from.platform,
            session: member.session,
        });

        return [
            ...(reply.trim() ? say(reply) : []),
            ...actions.map(({ id, title, detail }) => ({
                kind: 'proposal' as const,
                actionId: id,
                title,
                detail,
            })),
        ];
    }

    async answer(input: IncomingChatAnswer): Promise<ChatAnswerOutcome> {
        const member = await this.memberFor(input.from);
        if ('missing' in member) {
            return {
                settled: false,
                text: `${input.from.userName}, I don't know who you are in Kodus yet. Mention me to connect your account.`,
            };
        }
        try {
            const { title, status, result } =
                await this.answerPendingAction.execute({
                    id: input.actionId,
                    answer: input.answer,
                    owner: {
                        organizationId: member.organizationId,
                        userId: member.userId,
                    },
                    session: member.session,
                });
            const by = input.from.userName;
            return {
                settled: true,
                title,
                text: {
                    done: `✅ Done. Confirmed by ${by}.`,
                    cancelled: `Cancelled by ${by}.`,
                    failed: `❌ It failed. ${reasonOf(result)}`.trim(),
                }[status],
            };
        } catch (error) {
            if (!(error instanceof GoneException)) throw error;
            return {
                settled: false,
                text: `${input.from.userName}, only the person who asked can answer that, once and within 15 minutes.`,
            };
        }
    }

    /** How someone Kody cannot act for yet gets there. */
    private wayIn(
        missing: 'server' | 'account',
        { userName, workspaceId }: ChatIdentity,
    ): OutgoingChatMessage {
        if (missing === 'server') {
            return {
                kind: 'link',
                text: `Hi ${userName}! This server isn't connected to Kodus yet. An owner of your Kodus organization can connect it in the settings.`,
                label: 'Open Kodus settings',
                url: this.discord.webUrl('/settings/chat'),
            };
        }
        return {
            kind: 'link',
            text: `Hi ${userName}! Connect your Discord account to Kodus so I know who you are, then ask me again.`,
            label: 'Connect my account',
            url: this.discord.webUrl(
                `/chat/connect?server=${encodeURIComponent(workspaceId)}`,
            ),
        };
    }

    /** Who this is in Kodus, with a session of their own to act with. */
    private async memberFor(
        who: ChatIdentity,
    ): Promise<LinkedMember | { missing: 'server' | 'account' }> {
        const connection = await this.repository.findConnection(
            who.platform,
            who.workspaceId,
        );
        if (!connection) return { missing: 'server' };
        const { organizationId, teamId } = connection;
        const userId = await this.repository.findMember(who, organizationId);
        // No session once they left the organization or lost their account.
        const token =
            userId &&
            (await this.auth.createMemberSession(userId, organizationId));
        if (!token) return { missing: 'account' };
        return {
            userId,
            organizationId,
            teamId,
            session: {
                authorization: `Bearer ${token}`,
                ip: addressOf(userId),
            },
        };
    }
}

const say = (text: string): OutgoingChatMessage[] => [{ kind: 'text', text }];

/**
 * The API limits calls per address, and in chat everyone calls from ours: a
 * private one made from the member keeps the limit per person.
 */
function addressOf(userId: string): string {
    const groups = createHash('sha256')
        .update(userId)
        .digest('hex')
        .slice(0, 28)
        .match(/.{4}/g);
    return `fd00:${groups.join(':')}`;
}

/** The API's own explanation of a refusal, when it gave one. */
function reasonOf(result: unknown): string {
    if (typeof result === 'string') return result.slice(0, 300);
    const message = (result as { message?: unknown } | undefined)?.message;
    const text = Array.isArray(message) ? message.join('. ') : message;
    return typeof text === 'string' ? text.slice(0, 300) : '';
}
