import { createHash } from 'node:crypto';

import { GoneException, Inject, Injectable } from '@nestjs/common';

import { AnswerPendingActionUseCase } from '@libs/agents/application/use-cases/answer-pending-action.use-case';
import {
    ChatWithMemberUseCase,
    ProposedAction,
} from '@libs/agents/application/use-cases/chat-with-member.use-case';
import {
    callAsMember,
    type MemberSession,
} from '@libs/agents/infrastructure/services/agents/operations/member-api.client';
import { createThreadId } from '@libs/common/utils/thread-id';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import {
    AUTH_SERVICE_TOKEN,
    IAuthService,
} from '@libs/identity/domain/auth/contracts/auth.service.contracts';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import type { Repositories } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositories.type';

import { ChatApps } from './chat-apps';
import type {
    AnsweredChange,
    ChatAnswerOutcome,
    ChatIdentity,
    IncomingChatAnswer,
    IncomingChatMessage,
    OutgoingChatMessage,
    ProposedChange,
} from './chat-channels.types';
import { workspaceOf } from './chat-connections.service';
import {
    ChatChannelsRepository,
    type ChatConnection,
} from './persistence/chat-channels.repository';
import {
    describeFields,
    namesRepository,
    namesRule,
    type KnownRule,
} from './proposal-text';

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
        private readonly apps: ChatApps,
        private readonly chatWithMember: ChatWithMemberUseCase,
        private readonly answerPendingAction: AnswerPendingActionUseCase,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfig: IIntegrationConfigService,
        @Inject(AUTH_SERVICE_TOKEN)
        private readonly auth: IAuthService,
        @Inject(USER_SERVICE_TOKEN)
        private readonly users: IUsersService,
    ) {}

    async reply(message: IncomingChatMessage): Promise<OutgoingChatMessage[]> {
        const { from, text, threadId, channelId, notice } = message;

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
            chatChannelId: channelId,
            // One of another organization that had this chat before says
            // nothing to this one.
            ...(notice?.organizationId === member.organizationId
                ? { notice }
                : {}),
            session: member.session,
        });

        const changes = await this.inWords(actions, member);
        return [
            ...(reply.trim() ? say(reply) : []),
            ...(changes.length ? [{ kind: 'proposal' as const, changes }] : []),
        ];
    }

    async answer(input: IncomingChatAnswer): Promise<ChatAnswerOutcome> {
        const { from, changes, answer } = input;
        const member = await this.memberFor(from);
        if ('missing' in member) {
            return {
                settled: false,
                text: `${from.userName}, I don't know who you are in Kodus yet. Mention me to find out how to change that.`,
            };
        }

        const ended: AnsweredChange[] = [];
        let answered = 0;
        // One at a time, in the order they were shown.
        for (const change of changes) {
            const outcome = await this.answerOne(change, answer, member);
            if (outcome) answered += 1;
            ended.push({
                ...change,
                outcome: outcome ?? '⚠️ Already answered, replaced or expired.',
            });
        }
        if (!answered) {
            return {
                settled: false,
                text: `${from.userName}, this can no longer be answered: only the person who asked can, once, within 15 minutes, and not after asking for something else instead.`,
            };
        }
        return { settled: true, changes: ended, by: from.userName };
    }

    /** How it ended, or null when there was nothing left to answer. */
    private async answerOne(
        change: ProposedChange,
        answer: IncomingChatAnswer['answer'],
        { organizationId, userId, session }: LinkedMember,
    ): Promise<string | null> {
        try {
            const { status, result } = await this.answerPendingAction.execute({
                id: change.actionId,
                answer,
                owner: { organizationId, userId },
                session,
            });
            return {
                done: '✅ Done.',
                cancelled: '✖️ Cancelled.',
                failed: `❌ Failed. ${reasonOf(result)}`.trim(),
            }[status];
        } catch (error) {
            if (error instanceof GoneException) return null;
            throw error;
        }
    }

    private async inWords(
        actions: ProposedAction[],
        member: LinkedMember,
    ): Promise<ProposedChange[]> {
        const { organizationId, teamId } = member;
        const fields = actions.flatMap((action) => action.fields);
        const [repositories, rules] = await Promise.all([
            namesRepository(fields)
                ? this.integrationConfig.findIntegrationConfigFormatted<
                      Repositories[]
                  >(IntegrationConfigKey.REPOSITORIES, {
                      organizationId,
                      teamId,
                  })
                : [],
            namesRule(fields) ? rulesSeenBy(member) : [],
        ]);
        const known = {
            organizationId,
            teamId,
            repositories: repositories ?? [],
            rules,
        };
        return actions.map(({ id, title, fields: own }) => ({
            actionId: id,
            title,
            text: describeFields(own, known),
        }));
    }

    /** How someone Kody cannot act for yet gets there. */
    private wayIn(
        missing: 'workspace' | 'account',
        { platform, userName, workspaceId }: ChatIdentity,
    ): OutgoingChatMessage {
        const { name, signIn, workspaceNoun } = this.apps.get(platform);
        if (missing === 'workspace') {
            return {
                kind: 'link',
                text: `Hi ${userName}! This ${workspaceNoun} isn't connected to Kodus yet. An owner of your Kodus organization can connect it in the settings.`,
                label: 'Open Kodus settings',
                url: this.apps.webUrl('/settings/plugins?tab=chat'),
            };
        }
        if (!signIn) {
            return {
                kind: 'text',
                text: `Hi ${userName}! I know people here by their ${name} email, and no member of this Kodus workspace has yours. Ask an owner of your Kodus organization to invite it.`,
            };
        }
        return {
            kind: 'link',
            text: `Hi ${userName}! Connect your ${name} account to Kodus so I know who you are, then ask me again.`,
            label: 'Connect my account',
            url: this.apps.webUrl(
                `/chat/connect?${new URLSearchParams({ platform, workspace: workspaceId })}`,
            ),
        };
    }

    /** Who this is in Kodus, with a session of their own to act with. */
    private async memberFor(
        who: ChatIdentity,
    ): Promise<LinkedMember | { missing: 'workspace' | 'account' }> {
        const connection = await this.repository.findConnection(
            who.platform,
            who.workspaceId,
        );
        if (!connection) return { missing: 'workspace' };
        const { organizationId, teamId } = connection;
        const userId =
            (await this.repository.findMember(who, organizationId)) ??
            (await this.memberByEmail(who, connection));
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

    /**
     * Where the platform vouches for people's emails, whoever has a member's
     * is that member. Looked up each time: it ends when either side changes.
     */
    private async memberByEmail(
        who: ChatIdentity,
        connection: ChatConnection,
    ): Promise<string | undefined> {
        const email = await this.apps
            .get(who.platform)
            .emailOf?.(who, workspaceOf(connection));
        if (!email) return undefined;
        const members = await this.users.findInOrganizationByEmailsIgnoringCase(
            [email],
            connection.organizationId,
        );
        // Two accounts that differ in letter case: nobody can tell which.
        return members.length === 1 ? members[0].uuid : undefined;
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

/** Without the names, the card shows the ids: it is still the same change. */
async function rulesSeenBy({ session }: LinkedMember): Promise<KnownRule[]> {
    try {
        const { ok, data } = await callAsMember(
            {
                operationId: 'KodyRulesController_getKodyRulesIndex',
                method: 'GET',
                url: '/kody-rules/index',
            },
            session,
        );
        const rules = (data as { data?: unknown } | undefined)?.data;
        return ok && Array.isArray(rules) ? rules : [];
    } catch {
        return [];
    }
}

/** What Nest says when a role is refused. */
const REFUSED = 'Forbidden resource';

/** The API's own explanation of a refusal, when it gave one. */
function reasonOf(result: unknown): string {
    if (typeof result === 'string') return result.slice(0, 300);
    const message = (result as { message?: unknown } | undefined)?.message;
    const text = Array.isArray(message) ? message.join('. ') : message;
    if (text === REFUSED) return 'Your role in Kodus does not allow this.';
    return typeof text === 'string' ? text.slice(0, 300) : '';
}
