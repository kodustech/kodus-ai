import { createHash, randomBytes } from 'node:crypto';

import {
    BadGatewayException,
    ConflictException,
    ForbiddenException,
    GoneException,
    Injectable,
    ServiceUnavailableException,
} from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';

import { DiscordApp } from './discord/discord-app';
import type { DiscordAuthorization } from './discord/discord-api';
import {
    AUTHORIZATION_TTL_MS,
    ChatAuthorizationTarget,
} from './persistence/chat-channels.models';
import { ChatChannelsRepository } from './persistence/chat-channels.repository';

/** The signed-in member doing this. */
export interface ConnectingMember {
    userId: string;
    organizationId: string;
    /** Whether their role may connect Kodus to a chat workspace. */
    mayConnectWorkspace: boolean;
}

export interface DiscordConnectionView {
    /** Whether this install has a Discord application set up. */
    available: boolean;
    /** The address to register in Discord when setting one up. */
    redirectUri: string;
    /** The server connected to this workspace. */
    server: { id: string; name: string } | null;
    /** The Discord account of whoever is asking. */
    account: { name: string } | null;
}

export interface AuthorizationOutcome {
    connected: ChatAuthorizationTarget;
    accountName: string;
    serverName?: string;
}

const PLATFORM = 'discord';

const sha256 = (value: string) =>
    createHash('sha256').update(value).digest('hex');

/**
 * Connects a Kodus workspace to a Discord server, and members to their
 * Discord accounts. Both go through Discord's own sign-in, so it is Discord
 * that says who someone is and which server they manage.
 */
@Injectable()
export class ChatConnectionsService {
    private readonly logger = createLogger(ChatConnectionsService.name);

    constructor(
        private readonly repository: ChatChannelsRepository,
        private readonly discord: DiscordApp,
    ) {}

    async view(
        member: ConnectingMember,
        teamId: string,
    ): Promise<DiscordConnectionView> {
        const [server, account] = await Promise.all([
            this.repository.findTeamConnection(
                PLATFORM,
                member.organizationId,
                teamId,
            ),
            this.repository.findAccount(
                PLATFORM,
                member.organizationId,
                member.userId,
            ),
        ]);
        return {
            available: this.discord.available,
            redirectUri: this.discord.redirectUri,
            server: server
                ? { id: server.workspaceId, name: server.workspaceName }
                : null,
            account: account ? { name: account.chatUserName } : null,
        };
    }

    /** The page of Discord to send the member to. */
    async start(
        member: ConnectingMember,
        teamId: string,
        connects: ChatAuthorizationTarget,
        /** The server they came from, when they came from a conversation. */
        serverId?: string,
    ): Promise<string> {
        if (!this.discord.available) {
            throw new ServiceUnavailableException(
                'Discord is not set up on this Kodus install yet.',
            );
        }
        if (connects === 'workspace') {
            this.assertMayConnect(member);
            const current = await this.repository.findTeamConnection(
                PLATFORM,
                member.organizationId,
                teamId,
            );
            if (current) throw alreadyConnected(current.workspaceName);
        } else if (serverId) {
            const server = await this.repository.findConnection(
                PLATFORM,
                serverId,
            );
            if (server && server.organizationId !== member.organizationId) {
                throw otherOrganization(server.workspaceName);
            }
        }

        const state = randomBytes(24).toString('base64url');
        await this.repository.startAuthorization({
            stateHash: sha256(state),
            platform: PLATFORM,
            connects,
            organizationId: member.organizationId,
            teamId,
            userId: member.userId,
            expiresAt: new Date(Date.now() + AUTHORIZATION_TTL_MS),
        });
        return this.discord.api.authorizationUrl({
            state,
            redirectUri: this.discord.redirectUri,
            addsBot: connects === 'workspace',
        });
    }

    /** The member is back from Discord. */
    async finish(
        member: ConnectingMember,
        state: string,
        code: string,
    ): Promise<AuthorizationOutcome> {
        const started = await this.repository.takeAuthorization(
            sha256(state),
            member,
        );
        if (!started) {
            throw new GoneException(
                'This connection has expired or was already finished. Start it again.',
            );
        }

        const { user, server } = await this.whoAuthorized(code);
        if (started.connects === 'workspace') {
            // Their role may have changed while they were away.
            this.assertMayConnect(member);
            if (!server) {
                throw new BadGatewayException(
                    'Discord did not say which server you chose. Start it again.',
                );
            }
            const current = await this.repository.findTeamConnection(
                PLATFORM,
                member.organizationId,
                started.teamId,
            );
            if (current && current.workspaceId !== server.id) {
                throw alreadyConnected(current.workspaceName);
            }
            const connection = await this.repository.connect({
                platform: PLATFORM,
                workspaceId: server.id,
                workspaceName: server.name,
                organizationId: member.organizationId,
                teamId: started.teamId,
                connectedBy: member.userId,
            });
            if (connection.organizationId !== member.organizationId) {
                throw otherOrganization(server.name);
            }
            if (connection.teamId !== started.teamId) {
                throw new ConflictException(
                    `${server.name} is connected to another workspace of your organization.`,
                );
            }
        }
        await this.repository.linkMember({
            platform: PLATFORM,
            chatUserId: user.id,
            chatUserName: user.name,
            organizationId: member.organizationId,
            userId: member.userId,
        });
        return {
            connected: started.connects,
            accountName: user.name,
            ...(started.connects === 'workspace'
                ? { serverName: server.name }
                : {}),
        };
    }

    async disconnectServer(
        member: ConnectingMember,
        teamId: string,
    ): Promise<void> {
        await this.repository.disconnect(
            PLATFORM,
            member.organizationId,
            teamId,
        );
    }

    async disconnectAccount(member: ConnectingMember): Promise<void> {
        await this.repository.unlinkMember(
            PLATFORM,
            member.organizationId,
            member.userId,
        );
    }

    private async whoAuthorized(code: string): Promise<DiscordAuthorization> {
        const { api, clientSecret, redirectUri } = this.discord;
        try {
            return await api.authorize({ code, redirectUri, clientSecret });
        } catch (error) {
            this.logger.error({
                message: 'Discord refused an authorization',
                context: ChatConnectionsService.name,
                error,
            });
            throw new BadGatewayException(
                'Discord did not confirm the authorization. Start it again.',
            );
        }
    }

    private assertMayConnect(member: ConnectingMember): void {
        if (!member.mayConnectWorkspace) {
            throw new ForbiddenException(
                'Only an owner of your Kodus organization can connect a server.',
            );
        }
    }
}

const alreadyConnected = (name: string) =>
    new ConflictException(
        `This workspace is already connected to ${name}. Disconnect it first.`,
    );

const otherOrganization = (name: string) =>
    new ConflictException(
        `${name} is connected to another Kodus organization.`,
    );
