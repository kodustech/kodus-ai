const API = 'https://discord.com/api/v10';
const TIMEOUT_MS = 10_000;

/**
 * What the bot asks for in a server: see channels, send messages, open and
 * write in threads, read their history, react, and post cards and files.
 */
const BOT_PERMISSIONS = '309237763136';

/** What Discord vouches for when someone authorizes us. */
export interface DiscordAuthorization {
    user: { id: string; name: string };
    /** The server they added the bot to, which they have to manage. */
    server?: { id: string; name: string };
}

/** The part of Discord's API the chat SDK does not cover. */
export class DiscordApi {
    private application?: Promise<{ id: string }>;

    constructor(private readonly botToken: string) {}

    /** The application the token belongs to, so nobody has to configure it. */
    async applicationId(): Promise<string> {
        this.application ??= this.call<{ id: string }>('/applications/@me', {
            headers: { authorization: `Bot ${this.botToken}` },
        });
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
    }): Promise<DiscordAuthorization> {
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
            ...(grant.guild
                ? { server: { id: grant.guild.id, name: grant.guild.name } }
                : {}),
        };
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
