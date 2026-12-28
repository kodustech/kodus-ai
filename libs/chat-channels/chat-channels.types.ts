export const CHAT_PLATFORMS = ['slack', 'discord'] as const;
export type ChatPlatform = (typeof CHAT_PLATFORMS)[number];

/** Someone, in a chat workspace (a Slack workspace, a Discord server). */
export interface ChatIdentity {
    platform: ChatPlatform;
    /** The chat workspace's id on its platform. */
    workspaceId: string;
    userId: string;
    userName: string;
}

export interface IncomingChatMessage {
    from: ChatIdentity;
    /** The conversation on the platform (a thread). */
    threadId: string;
    /** The channel, or direct message, it is in. */
    channelId: string;
    /** What they wrote, without the mention of Kody. */
    text: string;
    /** The notice of Kody they are answering. */
    notice?: ChatNoticeContent;
}

/** What a notice said. */
export interface ChatNoticeContent {
    organizationId: string;
    title: string;
    body?: string;
    url?: string;
}

export interface IncomingChatAnswer {
    from: ChatIdentity;
    /** Everything the buttons they clicked stand for. */
    changes: ProposedChange[];
    answer: 'confirm' | 'cancel';
}

/** A change waiting for the person who asked, in words. */
export interface ProposedChange {
    actionId: string;
    /** What it does. */
    title: string;
    /** To what, and with which values: all of it, written by the server. */
    text: string;
}

/** With how it ended, in words. */
export type AnsweredChange = ProposedChange & { outcome: string };

/** What Kody posts back. Each platform draws it its own way. */
export type OutgoingChatMessage =
    | { kind: 'text'; text: string }
    | { kind: 'link'; text: string; label: string; url: string }
    | { kind: 'proposal'; changes: ProposedChange[] };

/** How a proposed change ended. Not `settled`: it still waits for its owner. */
export type ChatAnswerOutcome =
    | { settled: true; changes: AnsweredChange[]; by: string }
    | { settled: false; text: string };
