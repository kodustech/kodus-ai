import type { ChatWorkspace } from '../chat-channels.types';

const API = 'https://discord.com/api/v10';
const TIMEOUT_MS = 10_000;

/** Discord's permission bits that let someone administer a server. */
const ADMINISTRATOR = 1n << 3n;
const MANAGE_GUILD = 1n << 5n;

/** The few reads of Discord's API the chat SDK does not cover. */
export class DiscordApi {
    constructor(private readonly botToken: string) {}

    /** The application the token belongs to: the token is all we ask for. */
    async applicationId(): Promise<string> {
        const { id } = await this.get<{ id: string }>('/applications/@me');
        return id;
    }

    /** The server, and whether this person administers it. */
    async server(serverId: string, userId: string): Promise<ChatWorkspace> {
        const [server, member] = await Promise.all([
            this.get<{
                name: string;
                owner_id: string;
                roles: { id: string; permissions: string }[];
            }>(`/guilds/${serverId}`),
            this.get<{ roles: string[] }>(
                `/guilds/${serverId}/members/${userId}`,
            ),
        ]);
        const permissions = server.roles
            // The role everyone has carries the server's own id.
            .filter(({ id }) => id === serverId || member.roles.includes(id))
            .reduce((all, role) => all | BigInt(role.permissions), 0n);
        return {
            name: server.name,
            managedByUser:
                server.owner_id === userId ||
                (permissions & (ADMINISTRATOR | MANAGE_GUILD)) !== 0n,
        };
    }

    private async get<T>(path: string): Promise<T> {
        const response = await fetch(`${API}${path}`, {
            headers: { authorization: `Bot ${this.botToken}` },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) {
            throw new Error(
                `Discord answered ${response.status} to GET ${path}`,
            );
        }
        return (await response.json()) as T;
    }
}
