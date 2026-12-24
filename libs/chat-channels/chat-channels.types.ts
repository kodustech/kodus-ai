export type ChatPlatform = 'discord';

/** Someone, in a chat workspace (a Discord server). */
export interface ChatIdentity {
    platform: ChatPlatform;
    /** The chat workspace's id on its platform. */
    workspaceId: string;
    userId: string;
    userName: string;
}

export interface ChatWorkspace {
    name: string;
    /** Whether this person administers the chat workspace itself. */
    managedByUser: boolean;
}

export interface IncomingChatMessage {
    from: ChatIdentity;
    /** The conversation on the platform (a thread). */
    threadId: string;
    /** What they wrote, without the mention of Kody. */
    text: string;
    /** Read only when the person or the workspace is not linked yet. */
    workspace: () => Promise<ChatWorkspace>;
}

export interface IncomingChatAnswer {
    from: ChatIdentity;
    actionId: string;
    answer: 'confirm' | 'cancel';
}

/** What Kody posts back. Each platform draws it its own way. */
export type OutgoingChatMessage =
    | { kind: 'text'; text: string }
    | { kind: 'link'; text: string; label: string; url: string }
    | { kind: 'proposal'; actionId: string; title: string; detail: string };

/** How a proposed change ended. Not `settled`: it still waits for its owner. */
export type ChatAnswerOutcome =
    | { settled: true; title: string; text: string }
    | { settled: false; text: string };
