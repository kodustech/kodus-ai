import { Injectable } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { EVENT_DEFAULTS } from '@libs/notifications/domain/catalog/defaults';
import type { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import type {
    ChatDestination,
    ChatNoticePerson,
    ChatNoticeQuery,
    ChatNotices,
    ChatNoticeTarget,
    ChatNoticeText,
} from '@libs/notifications/domain/contracts/chat-notices.contract';

import type { ChatNotice, ChatPlace } from '../chat-app';
import { ChatApps } from '../chat-apps';
import { workspaceOf } from '../chat-connections.service';
import {
    ChatChannelsRepository,
    type ChatConnection,
} from '../persistence/chat-channels.repository';

const HINT = 'Reply here to ask me about it.';

/** Where an event goes in a chat: as chosen there, or as it comes. */
export function routeOf(
    { noticeChannel, noticeRoutes }: ChatConnection,
    event: NotificationEvent,
): { to: ChatDestination; channel?: ChatPlace } {
    const chosen = noticeRoutes?.find((route) => route.event === event);
    const to = chosen?.to ?? EVENT_DEFAULTS[event].chat ?? 'off';
    return to === 'channel'
        ? { to, channel: chosen?.channel ?? noticeChannel }
        : { to };
}

/**
 * Posts notifications in the chats an organization connected. Runs wherever
 * notifications are delivered (the worker), so it only makes plain HTTP
 * calls: the connection to the platform is the API's.
 */
@Injectable()
export class ChatNoticesService implements ChatNotices {
    private readonly logger = createLogger(ChatNoticesService.name);

    constructor(
        private readonly repository: ChatChannelsRepository,
        private readonly apps: ChatApps,
    ) {}

    async targetsOf(query: ChatNoticeQuery): Promise<ChatNoticeTarget[]> {
        const { event, organizationId, teamId } = query;
        const connections = await this.repository.findNoticeConnections(
            organizationId,
            teamId,
        );
        const targets: ChatNoticeTarget[] = [];
        const direct: ChatConnection[] = [];
        for (const connection of connections) {
            const { to, channel } = routeOf(connection, event);
            if (to === 'direct') direct.push(connection);
            if (to !== 'channel') continue;
            const called = await Promise.all(
                (await query.mentions()).map((person) =>
                    this.accountOf(person, connection),
                ),
            );
            targets.push({
                ...placeOf(connection),
                to: { channelId: channel.id },
                mentions: called.filter(Boolean),
            });
        }
        if (!direct.length) return targets;

        for (const person of await query.direct()) {
            // In one chat only: it is the same person in all of them.
            for (const connection of direct) {
                const chatUserId = await this.accountOf(person, connection);
                if (!chatUserId) continue;
                targets.push({
                    ...placeOf(connection),
                    to: { chatUserId },
                    mentions: [],
                });
                break;
            }
        }
        return targets;
    }

    async post(target: ChatNoticeTarget, text: ChatNoticeText): Promise<void> {
        const { platform, workspaceId, organizationId, to, mentions } = target;
        const connection = await this.repository.findConnection(
            platform,
            workspaceId,
        );
        // Disconnected, or connected to someone else, since it was sent.
        if (connection?.organizationId !== organizationId) return;

        const { event, title, body } = text;
        const url = this.addressOf(text.url);
        await this.say(connection, to, {
            title,
            body,
            mentions,
            hint: HINT,
            ...(url ? { link: { label: labelOf(event, text.url), url } } : {}),
        });
    }

    /** Posts it, and remembers where: an answer to it is about it. */
    async say(
        connection: ChatConnection,
        to: ChatNoticeTarget['to'],
        notice: ChatNotice,
    ): Promise<void> {
        const { platform, workspaceId, organizationId } = connection;
        const position = await this.apps
            .get(platform)
            .notify(workspaceOf(connection), to, notice);
        try {
            await this.repository.saveNotice({
                platform,
                workspaceId,
                organizationId,
                ...position,
                title: notice.title,
                body: notice.body,
                url: notice.link?.url,
            });
        } catch (error) {
            // Failing here would post it again.
            this.logger.warn({
                message:
                    'Posted a notice, but Kody will not know what an answer to it is about',
                context: ChatNoticesService.name,
                error,
                metadata: { organizationId, platform },
            });
        }
    }

    /** Who a member is there. Not knowing never keeps a notice from going. */
    private async accountOf(
        { userId, email }: ChatNoticePerson,
        connection: ChatConnection,
    ): Promise<string | undefined> {
        const { platform, organizationId, workspaceId } = connection;
        try {
            const account = await this.repository.findAccount(
                platform,
                organizationId,
                userId,
            );
            if (account) return account.chatUserId;
            const chosen = await this.repository.findChosenByMember({
                organizationId,
                source: platform,
                workspaceId,
                userId,
            });
            if (chosen) return chosen.accountId;
            const person = await this.apps
                .get(platform)
                .personWith?.(email, workspaceOf(connection));
            return person?.id;
        } catch (error) {
            this.logger.warn({
                message: 'Could not look for a member in the chat',
                context: ChatNoticesService.name,
                error,
                metadata: { organizationId, platform },
            });
            return undefined;
        }
    }

    private addressOf(url: string | undefined): string | undefined {
        if (!url || /^https?:/.test(url)) return url || undefined;
        try {
            return this.apps.webUrl(url);
        } catch {
            // No address of the web app: the notice goes without the link.
            return undefined;
        }
    }
}

const placeOf = ({
    platform,
    organizationId,
    workspaceId,
}: ChatConnection) => ({
    platform: platform as ChatNoticeTarget['platform'],
    organizationId,
    workspaceId,
});

const labelOf = (event: NotificationEvent, url: string): string =>
    EVENT_DEFAULTS[event].actionLabel ??
    (url.startsWith('/') ? 'Open in Kodus' : 'Open pull request');
