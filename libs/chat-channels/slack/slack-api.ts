import type {
    ChatAuthorizationResult,
    ChatNotice,
    ChatPerson,
    ChatPlace,
    ChatPosition,
    ChatWorkspace,
} from '../chat-app';
import { cut } from '../chat-text';

const TIMEOUT_MS = 10_000;
/** Pages of 200: more channels than any team invites Kody to. */
const MAX_PAGES = 10;
/** Slack refuses a block above 3000 characters, escapes included. */
const NOTICE_BODY = 1_500;

/** Slack does not say it is a bot. */
const SLACKBOT = 'USLACKBOT';

/** What Kody asks for in a workspace: read where it is, write, know people. */
const BOT_SCOPES = [
    'app_mentions:read',
    'channels:history',
    'channels:read',
    'chat:write',
    'groups:history',
    'groups:read',
    'im:history',
    'mpim:history',
    'users:read',
    'users:read.email',
];

interface SlackUser {
    id: string;
    name?: string;
    team_id?: string;
    deleted?: boolean;
    is_bot?: boolean;
    is_stranger?: boolean;
    is_email_confirmed?: boolean;
    enterprise_user?: { teams?: string[] };
    profile?: { email?: string; display_name?: string; real_name?: string };
}

/** The part of Slack's API the chat SDK does not cover. */
export class SlackApi {
    constructor(
        private readonly address = process.env.SLACK_API_URL ||
            'https://slack.com/api/',
    ) {}

    /** The workspace a bot token belongs to. */
    async workspaceOf(token: string): Promise<ChatWorkspace> {
        const { team_id: id, team: name } = await this.call<{
            team_id: string;
            team: string;
        }>('auth.test', { token });
        return { id, name };
    }

    async person(
        token: string,
        workspaceId: string,
        by: { user: string } | { email: string },
    ): Promise<ChatPerson | undefined> {
        const { user } = await this.call<{ user: SlackUser }>(
            'user' in by ? 'users.info' : 'users.lookupByEmail',
            { token, ...by },
        );
        return personOf(user, workspaceId);
    }

    /** Everybody in the workspace, up to 10,000. */
    async everyone(token: string, workspaceId: string): Promise<ChatPerson[]> {
        const found: ChatPerson[] = [];
        let cursor = '';
        for (let page = 0; page < MAX_PAGES; page++) {
            const answer = await this.call<{
                members: SlackUser[];
                response_metadata?: { next_cursor?: string };
            }>('users.list', {
                token,
                limit: '1000',
                ...(cursor ? { cursor } : {}),
            });
            for (const user of answer.members) {
                const person = personOf(user, workspaceId);
                if (person) found.push(person);
            }
            cursor = answer.response_metadata?.next_cursor ?? '';
            if (!cursor) break;
        }
        return found;
    }

    /** The channels Kody was invited to: elsewhere it cannot write. */
    async channels(token: string): Promise<ChatPlace[]> {
        const found: ChatPlace[] = [];
        let cursor = '';
        for (let page = 0; page < MAX_PAGES; page++) {
            const answer = await this.call<{
                channels: ChatPlace[];
                response_metadata?: { next_cursor?: string };
            }>('users.conversations', {
                token,
                types: 'public_channel,private_channel',
                exclude_archived: 'true',
                limit: '200',
                ...(cursor ? { cursor } : {}),
            });
            found.push(
                ...answer.channels.map(({ id, name }) => ({ id, name })),
            );
            cursor = answer.response_metadata?.next_cursor ?? '';
            if (!cursor) break;
        }
        return found;
    }

    /** To a channel, or to a person by their id: Slack takes either. */
    async post(
        token: string,
        to: string,
        notice: ChatNotice,
    ): Promise<ChatPosition> {
        const { title, body, link, hint, mentions } = notice;
        const text = [
            [...mentions.map((id) => `<@${id}>`), `*${escaped(title)}*`].join(
                ' ',
            ),
            escaped(cut(body, NOTICE_BODY)),
            link ? `<${link.url}|${escaped(link.label)}>` : '',
        ]
            .filter(Boolean)
            .join('\n');
        const { channel, ts } = await this.call<{
            channel: string;
            ts: string;
        }>('chat.postMessage', {
            token,
            channel: to,
            // What a phone notification shows.
            text: escaped(title),
            blocks: JSON.stringify([
                { type: 'section', text: { type: 'mrkdwn', text } },
                ...(hint
                    ? [
                          {
                              type: 'context',
                              elements: [{ type: 'mrkdwn', text: hint }],
                          },
                      ]
                    : []),
            ]),
            unfurl_links: 'false',
            unfurl_media: 'false',
        });
        return { channelId: channel, messageId: ts };
    }

    /** The page of Slack that adds Kody to a workspace. */
    installUrl(options: {
        clientId: string;
        state: string;
        redirectUri: string;
    }): string {
        return page('https://slack.com/oauth/v2/authorize', {
            client_id: options.clientId,
            scope: BOT_SCOPES.join(','),
            redirect_uri: options.redirectUri,
            state: options.state,
        });
    }

    async install(options: {
        clientId: string;
        clientSecret: string;
        code: string;
        redirectUri: string;
    }): Promise<ChatAuthorizationResult> {
        const grant = await this.call<{
            access_token: string;
            bot_user_id: string;
            team: { id: string; name: string } | null;
            authed_user: { id: string };
        }>('oauth.v2.access', {
            client_id: options.clientId,
            client_secret: options.clientSecret,
            code: options.code,
            redirect_uri: options.redirectUri,
        });
        // A whole Enterprise organization at once: no workspace to connect.
        if (!grant.team) throw new Error('Slack named no workspace');
        const user = await this.person(grant.access_token, grant.team.id, {
            user: grant.authed_user.id,
        });
        return {
            user: {
                id: grant.authed_user.id,
                name: user?.name ?? grant.authed_user.id,
            },
            workspace: {
                id: grant.team.id,
                name: grant.team.name,
                credential: grant.access_token,
                kodyId: grant.bot_user_id,
            },
        };
    }

    /** The page of Slack where someone only says who they are. */
    signInUrl(options: {
        clientId: string;
        state: string;
        redirectUri: string;
        workspaceId?: string;
    }): string {
        return page('https://slack.com/openid/connect/authorize', {
            client_id: options.clientId,
            response_type: 'code',
            scope: 'openid profile',
            redirect_uri: options.redirectUri,
            state: options.state,
            ...(options.workspaceId ? { team: options.workspaceId } : {}),
        });
    }

    async signIn(options: {
        clientId: string;
        clientSecret: string;
        code: string;
        redirectUri: string;
    }): Promise<ChatAuthorizationResult> {
        const { access_token: token } = await this.call<{
            access_token: string;
        }>('openid.connect.token', {
            client_id: options.clientId,
            client_secret: options.clientSecret,
            code: options.code,
            redirect_uri: options.redirectUri,
        });
        // Used here and dropped: all we need is who they are.
        const who = await this.call<Record<string, string>>(
            'openid.connect.userInfo',
            { token },
        );
        return {
            user: { id: who['https://slack.com/user_id'], name: who.name },
            workspace: {
                id: who['https://slack.com/team_id'],
                name: who['https://slack.com/team_name'],
            },
        };
    }

    async uninstall(options: {
        token: string;
        clientId: string;
        clientSecret: string;
    }): Promise<void> {
        await this.call('apps.uninstall', {
            token: options.token,
            client_id: options.clientId,
            client_secret: options.clientSecret,
        });
    }

    /** Throws a SlackRefusal with Slack's reason, never a credential. */
    private async call<T>(
        method: string,
        { token, ...body }: Record<string, string>,
    ): Promise<T> {
        const response = await fetch(new URL(method, this.address), {
            method: 'POST',
            headers: token ? { authorization: `Bearer ${token}` } : {},
            body: new URLSearchParams(body),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) {
            throw new SlackRefusal(method, `HTTP ${response.status}`);
        }
        const answer = (await response.json()) as T & {
            ok: boolean;
            error?: string;
        };
        if (!answer.ok) throw new SlackRefusal(method, answer.error);
        return answer;
    }
}

export class SlackRefusal extends Error {
    constructor(
        method: string,
        /** Slack's own code: `invalid_auth`, `users_not_found`. */
        readonly reason = 'unknown',
    ) {
        super(`Slack answered ${reason} to ${method}`);
    }
}

/**
 * Nobody from another company in a shared channel: their email is whatever
 * their own Slack says it is.
 */
function personOf(
    user: SlackUser,
    workspaceId: string,
): ChatPerson | undefined {
    const belongs =
        user.team_id === workspaceId ||
        user.enterprise_user?.teams?.includes(workspaceId);
    if (
        !belongs ||
        user.is_stranger ||
        user.deleted ||
        user.is_bot ||
        user.id === SLACKBOT
    ) {
        return undefined;
    }
    const { profile } = user;
    return {
        id: user.id,
        name:
            profile?.display_name || profile?.real_name || user.name || user.id,
        ...(user.name ? { handle: user.name } : {}),
        ...(profile?.email && user.is_email_confirmed !== false
            ? { email: profile.email }
            : {}),
    };
}

/** Read as text: no link, no mention, and no `*` closing the bold early. */
const escaped = (text: string) =>
    text
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('*', '∗');

const page = (address: string, query: Record<string, string>) =>
    `${address}?${new URLSearchParams(query)}`;

/**
 * Slack's page that creates the application, filled in. Socket Mode: the
 * install opens the connection, so it needs no address Slack can reach.
 */
export function createAppUrl(redirectUri: string): string {
    const manifest = {
        display_information: {
            name: 'Kody',
            description: 'Code review by Kodus, from Slack',
        },
        features: {
            app_home: {
                home_tab_enabled: false,
                messages_tab_enabled: true,
                messages_tab_read_only_enabled: false,
            },
            bot_user: { display_name: 'Kody', always_online: true },
        },
        oauth_config: {
            // Slack takes no other kind. Only the sign-in uses it.
            ...(redirectUri.startsWith('https:')
                ? { redirect_urls: [redirectUri] }
                : {}),
            scopes: { bot: BOT_SCOPES },
        },
        settings: {
            event_subscriptions: {
                bot_events: [
                    'app_mention',
                    'app_uninstalled',
                    'message.channels',
                    'message.groups',
                    'message.im',
                    'message.mpim',
                ],
            },
            interactivity: { is_enabled: true },
            org_deploy_enabled: false,
            socket_mode_enabled: true,
            token_rotation_enabled: false,
        },
    };
    return page('https://api.slack.com/apps', {
        new_app: '1',
        manifest_json: JSON.stringify(manifest),
    });
}
