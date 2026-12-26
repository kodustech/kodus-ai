import type { NotificationEvent } from '../catalog/events';
import type { NotificationChannel } from '../enums';

/**
 * Where an event goes in the chat an organization connected: its channel, a
 * direct message to the people it is for, or nowhere.
 */
export const CHAT_DESTINATIONS = ['channel', 'direct', 'off'] as const;
export type ChatDestination = (typeof CHAT_DESTINATIONS)[number];

export type ChatNoticeChannel =
    NotificationChannel.SLACK | NotificationChannel.DISCORD;

export interface ChatNoticePerson {
    userId: string;
    email: string;
}

/** One message to post. Plain data: a retry reads it back from its row. */
export interface ChatNoticeTarget {
    platform: ChatNoticeChannel;
    organizationId: string;
    workspaceId: string;
    to: { channelId: string } | { chatUserId: string };
    /** Chat accounts to call in the message. */
    mentions: string[];
}

export interface ChatNoticeQuery {
    event: NotificationEvent;
    organizationId: string;
    /** Only the chats this team connected. Absent: every one of the org's. */
    teamId?: string;
    /** Read only when a notice goes to a channel. */
    mentions(): Promise<ChatNoticePerson[]>;
    /** Read only when a notice goes to people. */
    direct(): Promise<ChatNoticePerson[]>;
}

export interface ChatNoticeText {
    event: NotificationEvent;
    title: string;
    body: string;
    /** A path of the web app, or an address elsewhere. */
    url?: string;
}

/**
 * Notifications in the organization's Slack or Discord. Implemented by
 * `libs/chat-channels`, and only present in the processes that load it.
 */
export interface ChatNotices {
    targetsOf(query: ChatNoticeQuery): Promise<ChatNoticeTarget[]>;
    /** Throws when it was not posted. */
    post(target: ChatNoticeTarget, text: ChatNoticeText): Promise<void>;
}

export const CHAT_NOTICES_TOKEN = Symbol.for('ChatNotices');
