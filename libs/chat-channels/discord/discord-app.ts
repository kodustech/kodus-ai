import type {
    ChatApp,
    ChatNotice,
    ChatSignIn,
    ChatWorkspace,
} from '../chat-app';
import { DiscordApi } from './discord-api';
import { openDiscord } from './discord-line';

/** The Discord application this install uses. */
export class DiscordApp implements ChatApp {
    readonly platform = 'discord';
    readonly name = 'Discord';
    readonly workspaceNoun = 'server';
    readonly configured: boolean;
    readonly available: boolean;
    readonly signIn?: ChatSignIn;
    private readonly api: DiscordApi;

    constructor(
        private readonly keys: { botToken?: string; clientSecret?: string },
    ) {
        const { botToken, clientSecret } = keys;
        this.api = new DiscordApi(botToken);
        this.configured = Boolean(botToken);
        this.available = Boolean(botToken && clientSecret);
        if (!this.available) return;
        this.signIn = {
            pageUrl: ({ state, redirectUri, connects }) =>
                this.api.authorizationUrl({
                    state,
                    redirectUri,
                    addsBot: connects === 'workspace',
                }),
            finish: ({ code, redirectUri }) =>
                this.api.authorize({ code, redirectUri, clientSecret }),
        };
    }

    setUpUrl(): string {
        return 'https://discord.com/developers/applications';
    }

    channels(server: ChatWorkspace) {
        return this.api.channels(server.id);
    }

    search(server: ChatWorkspace, name: string) {
        return this.api.search(server.id, name);
    }

    person(server: ChatWorkspace, id: string) {
        return this.api.person(server.id, id);
    }

    async notify(
        _: ChatWorkspace,
        to: Parameters<ChatApp['notify']>[1],
        notice: ChatNotice,
    ) {
        const channelId =
            'channelId' in to
                ? to.channelId
                : await this.api.directChannel(to.chatUserId);
        return this.api.post(channelId, notice);
    }

    /** Sent again after the wait it asks for (`retried`). */
    ignores(_: string, { status }: { status?: number }): boolean {
        return status === 429;
    }

    open({ logger }: Parameters<ChatApp['open']>[0]) {
        return openDiscord({
            token: this.keys.botToken,
            api: this.api,
            logger,
        });
    }
}
