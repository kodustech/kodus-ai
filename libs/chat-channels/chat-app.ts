import type { Adapter, Logger } from 'chat';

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
    ): Promise<{ name: string } | undefined>;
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
