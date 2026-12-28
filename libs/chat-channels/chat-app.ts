import type { Adapter, Logger, Message } from 'chat';

import type { ChatIdentity, ChatPlatform } from './chat-channels.types';
import type { CardStyle } from './chat-text';
import type { ChatAuthorizationTarget } from './persistence/chat-channels.models';

/** A chat workspace: a Slack workspace, a Discord server. */
export interface ChatWorkspace {
    id: string;
    name: string;
    /** What Kody needs to talk there, when each workspace has its own. */
    credential?: string;
    /** Kody's own user there, when each workspace has its own. */
    kodyId?: string;
}

/** A channel Kody can post in. */
export interface ChatPlace {
    id: string;
    name: string;
}

/** Somebody in a chat workspace. */
export interface ChatPerson {
    id: string;
    name: string;
    /** The name they are mentioned by, when it is another one. */
    handle?: string;
    /** Only when the platform vouches for it. */
    email?: string;
}

/** A message of a conversation, by the platform's own ids. */
export interface ChatPosition {
    channelId: string;
    messageId: string;
}

/** Something Kody says without being asked. All of it is plain text. */
export interface ChatNotice {
    title: string;
    body: string;
    link?: { label: string; url: string };
    /** Said smaller, at the end. */
    hint?: string;
    /** People to call, by their id there. */
    mentions: string[];
}

/** What the platform vouches for when someone authorizes us. */
export interface ChatAuthorizationResult {
    user: { id: string; name: string };
    /** The workspace they added Kody to, or the one their account is in. */
    workspace?: ChatWorkspace;
}

/** The platform's own page, where someone says who they are. */
export interface ChatSignIn {
    pageUrl(options: {
        state: string;
        redirectUri: string;
        connects: ChatAuthorizationTarget;
        /** The workspace connected already, when only the account is missing. */
        workspaceId?: string;
    }): Promise<string>;
    /** Who came back from that page. The code works once. */
    finish(options: {
        code: string;
        redirectUri: string;
        connects: ChatAuthorizationTarget;
    }): Promise<ChatAuthorizationResult>;
}

/** An open connection to the platform, for the bridge to talk through. */
export interface ChatLine {
    adapter: Adapter;
    /** The longest message it takes. */
    messageLimit: number;
    card: CardStyle;
    /** How a mention of Kody reads in a message. */
    mention: RegExp;
    /** Where what is being handled now comes from; undefined: from nowhere. */
    workspaceOf(threadId: string): string | undefined;
    /** The channel, or direct message, a conversation is in. */
    channelOf(threadId: string): string;
    /** What a message answers: the one its thread hangs from, or it quotes. */
    answers(
        threadId: string,
        message: Message,
    ): Promise<ChatPosition | undefined>;
    /** Makes a reply of the model safe to post. */
    clean?(text: string): string;
    /** Resolves when the connection ends. */
    listen(signal: AbortSignal): Promise<void>;
}

/**
 * All that is particular to a chat platform. The rest (who is talking, what
 * Kody answers, how it is posted) is the same for every one of them.
 */
export interface ChatApp {
    platform: ChatPlatform;
    /** As people call it. */
    name: string;
    /** What it calls a chat workspace. */
    workspaceNoun: string;
    /** Whether this install has what Kody needs to be online there. */
    configured: boolean;
    /** Whether people can connect it from Kodus. */
    available: boolean;
    /** Where whoever runs the install creates its application. */
    setUpUrl(redirectUri: string): string;
    /** Absent when the install is set up for one workspace, `only`. */
    signIn?: ChatSignIn;
    only?(): Promise<ChatWorkspace>;
    /** Their email, when the platform vouches for it. */
    emailOf?(
        who: ChatIdentity,
        workspace: ChatWorkspace,
    ): Promise<string | undefined>;
    /** Who has this email there. */
    personWith?(
        email: string,
        workspace: ChatWorkspace,
    ): Promise<{ id: string; name: string } | undefined>;
    /** Everybody there. Absent when the platform only lets us search. */
    everyone?(workspace: ChatWorkspace): Promise<ChatPerson[]>;
    /** Those whose name begins like this. */
    search?(workspace: ChatWorkspace, name: string): Promise<ChatPerson[]>;
    person?(
        workspace: ChatWorkspace,
        id: string,
    ): Promise<ChatPerson | undefined>;
    /** The channels Kody can post in. */
    channels(workspace: ChatWorkspace): Promise<ChatPlace[]>;
    /**
     * Posts a notice in a channel or to a person. By plain HTTP, so it works
     * from a process that holds no connection to the platform.
     */
    notify(
        workspace: ChatWorkspace,
        to: { channelId: string } | { chatUserId: string },
        notice: ChatNotice,
    ): Promise<ChatPosition>;
    /** Leaves a workspace that was disconnected. */
    leave?(workspace: ChatWorkspace): Promise<void>;
    /** Whether Kody is still in it. */
    isIn?(workspace: ChatWorkspace): Promise<boolean>;
    /** A problem the SDK reports that is none. */
    ignores?(message: string, details: { status?: number }): boolean;
    open(context: {
        logger: Logger;
        /** The workspace as it was connected, with its credential. */
        connected(workspaceId: string): Promise<ChatWorkspace | undefined>;
    }): Promise<ChatLine>;
}
