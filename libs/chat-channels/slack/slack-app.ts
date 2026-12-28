import type {
    ChatApp,
    ChatNotice,
    ChatSignIn,
    ChatWorkspace,
} from '../chat-app';
import type { ChatIdentity } from '../chat-channels.types';
import { createAppUrl, SlackApi, SlackRefusal } from './slack-api';
import { openSlack } from './slack-line';

/** Slack's reasons that mean Kody is no longer in the workspace. */
const GONE = ['account_inactive', 'invalid_auth', 'token_revoked'];

/**
 * The Slack application this install uses. With a bot token it talks to the
 * one workspace the token is of. With a client id and secret, to every
 * workspace that adds it, each with its own token.
 */
export class SlackApp implements ChatApp {
    readonly platform = 'slack';
    readonly name = 'Slack';
    readonly workspaceNoun = 'workspace';
    readonly configured: boolean;
    readonly available: boolean;
    readonly signIn?: ChatSignIn;
    readonly only?: () => Promise<ChatWorkspace>;
    private readonly api = new SlackApi();

    constructor(
        private readonly keys: {
            appToken?: string;
            botToken?: string;
            clientId?: string;
            clientSecret?: string;
        },
    ) {
        const { appToken, botToken, clientId, clientSecret } = keys;
        this.configured = Boolean(
            appToken && (botToken || (clientId && clientSecret)),
        );
        this.available = this.configured;
        if (!this.configured) return;
        if (botToken) {
            this.only = () => this.api.workspaceOf(botToken);
            return;
        }
        const client = { clientId, clientSecret };
        this.signIn = {
            pageUrl: async ({ connects, ...rest }) =>
                connects === 'workspace'
                    ? this.api.installUrl({ clientId, ...rest })
                    : this.api.signInUrl({ clientId, ...rest }),
            finish: ({ connects, ...rest }) =>
                connects === 'workspace'
                    ? this.api.install({ ...client, ...rest })
                    : this.api.signIn({ ...client, ...rest }),
        };
    }

    setUpUrl(redirectUri: string): string {
        return createAppUrl(redirectUri);
    }

    async emailOf({ userId }: ChatIdentity, workspace: ChatWorkspace) {
        const person = await this.api.person(
            this.tokenOf(workspace),
            workspace.id,
            { user: userId },
        );
        return person?.email;
    }

    async personWith(email: string, workspace: ChatWorkspace) {
        try {
            const person = await this.api.person(
                this.tokenOf(workspace),
                workspace.id,
                { email },
            );
            return person?.email ? person : undefined;
        } catch (error) {
            if (
                error instanceof SlackRefusal &&
                error.reason === 'users_not_found'
            ) {
                return undefined;
            }
            throw error;
        }
    }

    everyone(workspace: ChatWorkspace) {
        return this.api.everyone(this.tokenOf(workspace), workspace.id);
    }

    channels(workspace: ChatWorkspace) {
        return this.api.channels(this.tokenOf(workspace));
    }

    notify(
        workspace: ChatWorkspace,
        to: Parameters<ChatApp['notify']>[1],
        notice: ChatNotice,
    ) {
        return this.api.post(
            this.tokenOf(workspace),
            'channelId' in to ? to.channelId : to.chatUserId,
            notice,
        );
    }

    async leave(workspace: ChatWorkspace): Promise<void> {
        const { botToken, clientId, clientSecret } = this.keys;
        // The install's own application stays: connecting again needs it.
        if (botToken) return;
        await this.api.uninstall({
            token: this.tokenOf(workspace),
            clientId,
            clientSecret,
        });
    }

    async isIn(workspace: ChatWorkspace): Promise<boolean> {
        try {
            await this.api.workspaceOf(this.tokenOf(workspace));
            return true;
        } catch (error) {
            if (error instanceof SlackRefusal && GONE.includes(error.reason)) {
                return false;
            }
            throw error;
        }
    }

    /** "Kody is typing": not every channel shows it. */
    ignores(message: string): boolean {
        return message.includes('threads.setStatus');
    }

    async open({ logger, connected }: Parameters<ChatApp['open']>[0]) {
        const { appToken, botToken, clientId, clientSecret } = this.keys;
        return openSlack({
            appToken,
            logger,
            ...(botToken
                ? { botToken, workspaceId: (await this.only()).id }
                : { clientId, clientSecret, connected }),
        });
    }

    private tokenOf({ id, credential }: ChatWorkspace): string {
        const token = this.keys.botToken ?? credential;
        if (!token) throw new Error(`No Slack token for workspace ${id}`);
        return token;
    }
}
