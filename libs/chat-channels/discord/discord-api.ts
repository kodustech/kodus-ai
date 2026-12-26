import type {
    ChatAuthorizationResult,
    ChatNotice,
    ChatPlace,
    ChatPosition,
} from '../chat-app';
import { cut } from '../chat-text';

const API = 'https://discord.com/api/v10';
const TIMEOUT_MS = 10_000;
/** Kinds of channel with messages of their own: text and announcements. */
const WITH_MESSAGES = [0, 5];
/** Discord refuses a message above 2000 characters, escapes included. */
const NOTICE_BODY = 900;
/** Shows no preview of the links in it. */
const NO_PREVIEWS = 1 << 2;

/**
 * What the bot asks for in a server: see channels, send messages, open and
 * write in threads, read their history, react, and post cards and files.
 */
const BOT_PERMISSIONS = '309237763136';

/** The part of Discord's API the chat SDK does not cover. */
export class DiscordApi {
    private application?: Promise<{ id: string }>;

    constructor(private readonly botToken: string) {}

    /** The application the token belongs to, so nobody has to configure it. */
    async applicationId(): Promise<string> {
        this.application ??= this.asBot<{ id: string }>('/applications/@me');
        try {
            return (await this.application).id;
        } catch (error) {
            this.application = undefined;
            throw error;
        }
    }

    /** Discord's page where someone authorizes us. */
    async authorizationUrl(options: {
        state: string;
        redirectUri: string;
        addsBot: boolean;
    }): Promise<string> {
        const url = new URL('https://discord.com/oauth2/authorize');
        url.search = new URLSearchParams({
            client_id: await this.applicationId(),
            response_type: 'code',
            redirect_uri: options.redirectUri,
            state: options.state,
            scope: options.addsBot ? 'identify bot' : 'identify',
            ...(options.addsBot ? { permissions: BOT_PERMISSIONS } : {}),
        }).toString();
        return url.toString();
    }

    /** Who came back from that page. The code works once. */
    async authorize(options: {
        code: string;
        redirectUri: string;
        clientSecret: string;
    }): Promise<ChatAuthorizationResult> {
        const credentials = `${await this.applicationId()}:${options.clientSecret}`;
        const grant = await this.call<{
            access_token: string;
            guild?: { id: string; name: string };
        }>('/oauth2/token', {
            method: 'POST',
            headers: {
                authorization: `Basic ${Buffer.from(credentials).toString('base64')}`,
            },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                code: options.code,
                redirect_uri: options.redirectUri,
            }),
        });
        // Used here and dropped: all we need is who they are.
        const user = await this.call<{
            id: string;
            username: string;
            global_name?: string | null;
        }>('/users/@me', {
            headers: { authorization: `Bearer ${grant.access_token}` },
        });
        return {
            user: { id: user.id, name: user.global_name || user.username },
            // The server they added the bot to, which they have to manage.
            ...(grant.guild
                ? { workspace: { id: grant.guild.id, name: grant.guild.name } }
                : {}),
        };
    }

    /** Whether Kody can write in each is only known by writing. */
    async channels(serverId: string): Promise<ChatPlace[]> {
        const channels = await this.asBot<
            { id: string; name: string; type: number }[]
        >(`/guilds/${serverId}/channels`);
        return channels
            .filter(({ type }) => WITH_MESSAGES.includes(type))
            .map(({ id, name }) => ({ id, name }));
    }

    async directChannel(userId: string): Promise<string> {
        const { id } = await this.asBot<{ id: string }>('/users/@me/channels', {
            recipient_id: userId,
        });
        return id;
    }

    async post(channelId: string, notice: ChatNotice): Promise<ChatPosition> {
        const { title, body, link, hint, mentions } = notice;
        const content = [
            [
                ...mentions.map((id) => `<@${id}>`),
                `**${escaped(cut(title, 200))}**`,
            ].join(' '),
            escaped(cut(body, NOTICE_BODY)),
            link ? `[${escaped(link.label)}](${link.url})` : '',
            hint ? `-# ${hint}` : '',
        ]
            .filter(Boolean)
            .join('\n');
        const { id } = await this.asBot<{ id: string }>(
            `/channels/${channelId}/messages`,
            {
                content,
                flags: NO_PREVIEWS,
                // Whatever the text says, it calls only them.
                allowed_mentions: { users: mentions },
            },
        );
        return { channelId, messageId: id };
    }

    /** The message this one quotes. */
    async quotedBy(message: ChatPosition): Promise<ChatPosition | undefined> {
        const { message_reference: quoted } = await this.asBot<{
            message_reference?: { channel_id?: string; message_id?: string };
        }>(`/channels/${message.channelId}/messages/${message.messageId}`);
        return quoted?.message_id
            ? {
                  channelId: quoted.channel_id ?? message.channelId,
                  messageId: quoted.message_id,
              }
            : undefined;
    }

    private asBot<T>(path: string, body?: object): Promise<T> {
        return this.call<T>(path, {
            headers: {
                authorization: `Bot ${this.botToken}`,
                ...(body ? { 'content-type': 'application/json' } : {}),
            },
            ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        });
    }

    private async call<T>(path: string, init: RequestInit): Promise<T> {
        const response = await fetch(`${API}${path}`, {
            ...init,
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) {
            // Discord's reason ("invalid_client", "Unknown Guild"), never a
            // credential: those only travel in the request.
            const reason = (await response.text()).slice(0, 200);
            throw new Error(
                `Discord answered ${response.status} to ${path}: ${reason}`,
            );
        }
        return (await response.json()) as T;
    }
}

/** Read as text: Discord draws all of these. */
const escaped = (text: string) => text.replace(/[\\*_~`|>#[\]<]/g, '\\$&');
