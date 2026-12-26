import {
    ConflictException,
    Injectable,
    NotFoundException,
} from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import {
    CATEGORY_LABELS,
    CHAT_EVENTS,
    EVENT_DEFAULTS,
} from '@libs/notifications/domain/catalog/defaults';
import type { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import type { ChatDestination } from '@libs/notifications/domain/contracts/chat-notices.contract';

import type { ChatPlace } from '../chat-app';
import { ChatApps } from '../chat-apps';
import type { ChatPlatform } from '../chat-channels.types';
import { workspaceOf } from '../chat-connections.service';
import {
    ChatChannelsRepository,
    type ChatConnection,
} from '../persistence/chat-channels.repository';
import { ChatNoticesService, routeOf } from './chat-notices.service';

/** The Kodus workspace whose chat it is. */
export interface ChatOwner {
    organizationId: string;
    teamId: string;
}

export interface ChatNoticeSettings {
    /** Where notices go. Null: nobody picked one, so there are none. */
    channel: ChatPlace | null;
    events: {
        event: NotificationEvent;
        label: string;
        category: string;
        to: ChatDestination;
        /** Only when it goes to another channel. */
        channel?: ChatPlace;
    }[];
}

const WELCOME = {
    title: 'Notices from Kody will arrive here',
    body: 'Only what needs someone: a review that failed, a critical problem in a pull request, a rule I paused. Reply to any of them to ask me about it, or ask me to send some of them to another channel.',
    mentions: [] as string[],
};

/** What a chat hears about, chosen in Kodus or by asking Kody. */
@Injectable()
export class ChatNoticeSettingsService {
    private readonly logger = createLogger(ChatNoticeSettingsService.name);

    constructor(
        private readonly repository: ChatChannelsRepository,
        private readonly apps: ChatApps,
        private readonly notices: ChatNoticesService,
    ) {}

    async view(
        platform: ChatPlatform,
        owner: ChatOwner,
    ): Promise<ChatNoticeSettings> {
        const connection = await this.connectionOf(platform, owner);
        return {
            channel: connection.noticeChannel ?? null,
            events: CHAT_EVENTS.map((event) => {
                const { label, category } = EVENT_DEFAULTS[event];
                const { to, channel } = routeOf(connection, event);
                return {
                    event,
                    label,
                    category: CATEGORY_LABELS[category] ?? category,
                    to,
                    ...(channel && channel.id !== connection.noticeChannel?.id
                        ? { channel }
                        : {}),
                };
            }),
        };
    }

    async channels(
        platform: ChatPlatform,
        owner: ChatOwner,
    ): Promise<ChatPlace[]> {
        const connection = await this.connectionOf(platform, owner);
        return this.channelsOf(connection);
    }

    async setChannel(
        platform: ChatPlatform,
        owner: ChatOwner,
        nameOrId: string,
    ): Promise<ChatPlace> {
        const connection = await this.connectionOf(platform, owner);
        const channel = await this.channelCalled(nameOrId, connection);
        if (channel.id === connection.noticeChannel?.id) return channel;
        await this.greet(channel, connection);
        await this.repository.setNoticeChannel(connection, channel);
        return channel;
    }

    async stop(platform: ChatPlatform, owner: ChatOwner): Promise<void> {
        await this.repository.setNoticeChannel(
            await this.connectionOf(platform, owner),
            undefined,
        );
    }

    async setEvents(
        platform: ChatPlatform,
        owner: ChatOwner,
        change: {
            events: NotificationEvent[];
            to: ChatDestination;
            /** Another channel than the one notices go to. */
            channel?: string;
        },
    ): Promise<ChatNoticeSettings> {
        const connection = await this.connectionOf(platform, owner);
        if (!connection.noticeChannel) {
            throw new ConflictException(
                'Choose the channel notices go to first.',
            );
        }
        const { events, to } = change;
        const channel =
            to === 'channel' && change.channel
                ? await this.channelCalled(change.channel, connection)
                : undefined;
        const known = [
            connection.noticeChannel,
            ...(connection.noticeRoutes ?? []).map((route) => route.channel),
        ];
        if (channel && !known.some((place) => place?.id === channel.id)) {
            await this.greet(channel, connection);
        }
        await this.repository.setNoticeRoutes(connection, [
            ...(connection.noticeRoutes ?? []).filter(
                (route) => !events.includes(route.event as NotificationEvent),
            ),
            ...events.map((event) => ({
                event,
                to,
                // The usual one is followed when it changes, not copied.
                ...(channel && channel.id !== connection.noticeChannel.id
                    ? { channel }
                    : {}),
            })),
        ]);
        return this.view(platform, owner);
    }

    private async connectionOf(
        platform: ChatPlatform,
        { organizationId, teamId }: ChatOwner,
    ): Promise<ChatConnection> {
        const connection = await this.repository.findTeamConnection(
            platform,
            organizationId,
            teamId,
        );
        if (!connection) {
            throw new NotFoundException(
                `No ${this.apps.get(platform).name} is connected to this workspace.`,
            );
        }
        return connection;
    }

    private async channelsOf(connection: ChatConnection): Promise<ChatPlace[]> {
        const channels = await this.apps
            .get(connection.platform)
            .channels(workspaceOf(connection));
        return channels.sort((a, b) => a.name.localeCompare(b.name));
    }

    private async channelCalled(
        nameOrId: string,
        connection: ChatConnection,
    ): Promise<ChatPlace> {
        const wanted = nameOrId.replace(/^#/, '');
        const channels = await this.channelsOf(connection);
        const found = channels.filter(
            ({ id, name }) =>
                id === wanted || name.toLowerCase() === wanted.toLowerCase(),
        );
        if (found.length === 1) return found[0];
        if (found.length) {
            throw new ConflictException(
                `There is more than one channel called #${wanted}.`,
            );
        }
        throw new NotFoundException(
            connection.platform === 'slack'
                ? `Kody is not in a channel called #${wanted}. Someone there has to invite it first: /invite @Kody`
                : `Kody sees no text channel called #${wanted}.`,
        );
    }

    /** Also how we know Kody can write there. */
    private async greet(
        channel: ChatPlace,
        connection: ChatConnection,
    ): Promise<void> {
        try {
            await this.notices.say(
                connection,
                { channelId: channel.id },
                WELCOME,
            );
        } catch (error) {
            this.logger.warn({
                message:
                    'Kody could not write in the channel chosen for notices',
                context: ChatNoticeSettingsService.name,
                error,
                metadata: { organizationId: connection.organizationId },
            });
            throw new ConflictException(
                `Kody could not write in #${channel.name}. Check that it may send messages there.`,
            );
        }
    }
}
