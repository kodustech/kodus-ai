import { createHash, randomBytes } from 'node:crypto';

import {
    BadGatewayException,
    ConflictException,
    ForbiddenException,
    GoneException,
    Injectable,
    ServiceUnavailableException,
} from '@nestjs/common';

import { decrypt, encrypt } from '@libs/common/utils/crypto';
import { createLogger } from '@libs/core/log/logger';

import type { ChatApp, ChatPosition, ChatWorkspace } from './chat-app';
import { ChatApps } from './chat-apps';
import type { ChatPlatform } from './chat-channels.types';
import {
    AUTHORIZATION_TTL_MS,
    ChatAuthorizationTarget,
} from './persistence/chat-channels.models';
import {
    ChatChannelsRepository,
    type ChatConnection,
    type PostedNotice,
} from './persistence/chat-channels.repository';

/** The signed-in member doing this. */
export interface ConnectingMember {
    userId: string;
    email: string;
    organizationId: string;
    /** Whether their role may connect Kodus to a chat workspace. */
    mayConnectWorkspace: boolean;
}

export interface ChatConnectionView {
    /** Whether this install has an application of the platform set up. */
    available: boolean;
    /** Where to create one. */
    setUpUrl: string;
    /** The address to register in it. */
    redirectUri: string;
    /** The chat workspace connected to this one. */
    workspace: { id: string; name: string } | null;
    /** Who the member asking is there. */
    account: { name: string; matchedByEmail: boolean } | null;
    /** Whether they can say who they are by signing in to the platform. */
    signIn: boolean;
}

export interface AuthorizationOutcome {
    connected: ChatAuthorizationTarget;
    accountName: string;
    workspaceName?: string;
}

const sha256 = (value: string) =>
    createHash('sha256').update(value).digest('hex');

/**
 * Connects a Kodus workspace to a chat workspace, and members to their chat
 * accounts. Both go through the platform's own sign-in, so it is the platform
 * that says who someone is and which workspace they manage. An install set up
 * for a single workspace has nothing to sign in to: its token says which.
 */
@Injectable()
export class ChatConnectionsService {
    private readonly logger = createLogger(ChatConnectionsService.name);

    constructor(
        private readonly repository: ChatChannelsRepository,
        private readonly apps: ChatApps,
    ) {}

    async view(
        platform: ChatPlatform,
        member: ConnectingMember,
        teamId: string,
    ): Promise<ChatConnectionView> {
        const app = this.apps.get(platform);
        const [connection, account] = await Promise.all([
            this.repository.findTeamConnection(
                platform,
                member.organizationId,
                teamId,
            ),
            this.repository.findAccount(
                platform,
                member.organizationId,
                member.userId,
            ),
        ]);
        const redirectUri = this.apps.redirectUri(platform);
        const matched =
            !account && connection && app.available
                ? await this.matchedByEmail(app, member, connection)
                : undefined;
        return {
            available: app.available,
            setUpUrl: app.setUpUrl(redirectUri),
            redirectUri,
            workspace: connection
                ? { id: connection.workspaceId, name: connection.workspaceName }
                : null,
            account: account
                ? { name: account.chatUserName, matchedByEmail: false }
                : matched
                  ? { name: matched.name, matchedByEmail: true }
                  : null,
            signIn: Boolean(app.signIn),
        };
    }

    /**
     * The page of the platform to send the member to. Null when there is
     * nothing to ask there: the workspace is connected already.
     */
    async start(
        platform: ChatPlatform,
        member: ConnectingMember,
        teamId: string,
        connects: ChatAuthorizationTarget,
        /** Where they came from, when they came from a conversation. */
        workspaceId?: string,
    ): Promise<string | null> {
        const app = this.apps.get(platform);
        if (!app.available) {
            throw new ServiceUnavailableException(
                `${app.name} is not set up on this Kodus install yet.`,
            );
        }
        const current = await this.repository.findTeamConnection(
            platform,
            member.organizationId,
            teamId,
        );
        if (connects === 'workspace') {
            this.assertMayConnect(member, app);
            if (current) throw alreadyConnected(current.workspaceName);
            if (app.only) {
                await this.connect(app, member, teamId, await app.only());
                return null;
            }
        } else if (workspaceId) {
            const theirs = await this.repository.findConnection(
                platform,
                workspaceId,
            );
            if (theirs && theirs.organizationId !== member.organizationId) {
                throw otherOrganization(theirs.workspaceName);
            }
        }
        if (!app.signIn) {
            throw new ConflictException(
                `Kody knows people in ${app.name} by their email. Use there the email you use in Kodus.`,
            );
        }

        const state = randomBytes(24).toString('base64url');
        await this.repository.startAuthorization({
            stateHash: sha256(state),
            platform,
            connects,
            organizationId: member.organizationId,
            teamId,
            userId: member.userId,
            expiresAt: new Date(Date.now() + AUTHORIZATION_TTL_MS),
        });
        return app.signIn.pageUrl({
            state,
            redirectUri: this.apps.redirectUri(platform),
            connects,
            workspaceId: workspaceId ?? current?.workspaceId,
        });
    }

    /** The member is back from the platform's page. */
    async finish(
        platform: ChatPlatform,
        member: ConnectingMember,
        state: string,
        code: string,
    ): Promise<AuthorizationOutcome> {
        const app = this.apps.get(platform);
        const started = await this.repository.takeAuthorization(
            platform,
            sha256(state),
            member,
        );
        if (!started || !app.signIn) {
            throw new GoneException(
                'This connection has expired or was already finished. Start it again.',
            );
        }

        const { connects, teamId } = started;
        const { user, workspace } = await this.whoAuthorized(
            app,
            code,
            connects,
        );
        if (connects === 'workspace') {
            // Their role may have changed while they were away.
            this.assertMayConnect(member, app);
            if (!workspace) {
                throw new BadGatewayException(
                    `${app.name} did not say which ${app.workspaceNoun} you chose. Start it again.`,
                );
            }
            await this.connect(app, member, teamId, workspace);
        }
        await this.repository.linkMember({
            platform,
            chatUserId: user.id,
            chatUserName: user.name,
            organizationId: member.organizationId,
            userId: member.userId,
        });
        return {
            connected: connects,
            accountName: user.name,
            ...(connects === 'workspace'
                ? { workspaceName: workspace.name }
                : {}),
        };
    }

    async disconnectWorkspace(
        platform: ChatPlatform,
        member: ConnectingMember,
        teamId: string,
    ): Promise<void> {
        const connection = await this.repository.disconnect(
            platform,
            member.organizationId,
            teamId,
        );
        if (!connection) return;
        const app = this.apps.get(platform);
        try {
            await app.leave?.(workspaceOf(connection));
        } catch (error) {
            // Kody no longer answers there either way.
            this.logger.warn({
                message: `Could not leave a ${app.name} ${app.workspaceNoun}`,
                context: ChatConnectionsService.name,
                error,
            });
        }
    }

    async disconnectAccount(
        platform: ChatPlatform,
        member: ConnectingMember,
    ): Promise<void> {
        await this.repository.unlinkMember(
            platform,
            member.organizationId,
            member.userId,
        );
    }

    /** A connected workspace, with what Kody needs to talk there. */
    async workspace(
        platform: ChatPlatform,
        workspaceId: string,
    ): Promise<ChatWorkspace | undefined> {
        const connection = await this.repository.findConnection(
            platform,
            workspaceId,
        );
        return connection ? workspaceOf(connection) : undefined;
    }

    /** The notice Kody posted there, when that message is one. */
    async notice(
        platform: ChatPlatform,
        position: ChatPosition,
    ): Promise<PostedNotice | undefined> {
        return (
            (await this.repository.findNotice(platform, position)) ?? undefined
        );
    }

    async latestNotice(
        platform: ChatPlatform,
        channelId: string,
    ): Promise<PostedNotice | undefined> {
        return (
            (await this.repository.findLatestNotice(platform, channelId)) ??
            undefined
        );
    }

    /** The platform says Kody was removed from a workspace. */
    async removedFrom(
        platform: ChatPlatform,
        workspaceId: string,
    ): Promise<void> {
        const connection = await this.repository.findConnection(
            platform,
            workspaceId,
        );
        // The news can arrive after someone already added Kody again.
        const app = this.apps.get(platform);
        if (!connection || (await app.isIn?.(workspaceOf(connection)))) return;
        await this.repository.disconnect(
            platform,
            connection.organizationId,
            connection.teamId,
        );
    }

    private async connect(
        app: ChatApp,
        member: ConnectingMember,
        teamId: string,
        workspace: ChatWorkspace,
    ): Promise<void> {
        const { platform } = app;
        const { organizationId } = member;
        const current = await this.repository.findTeamConnection(
            platform,
            organizationId,
            teamId,
        );
        if (current && current.workspaceId !== workspace.id) {
            throw alreadyConnected(current.workspaceName);
        }
        const connection = await this.repository.connect({
            platform,
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            organizationId,
            teamId,
            connectedBy: member.userId,
            ...(workspace.credential
                ? {
                      credential: encrypt(workspace.credential),
                      kodyId: workspace.kodyId,
                  }
                : {}),
        });
        if (connection.organizationId !== organizationId) {
            throw otherOrganization(workspace.name);
        }
        if (connection.teamId !== teamId) {
            throw new ConflictException(
                `${workspace.name} is connected to another workspace of your organization.`,
            );
        }
    }

    /** The settings still open when the platform does not answer. */
    private async matchedByEmail(
        app: ChatApp,
        member: ConnectingMember,
        connection: ChatConnection,
    ): Promise<{ name: string } | undefined> {
        try {
            return await app.personWith?.(
                member.email,
                workspaceOf(connection),
            );
        } catch (error) {
            this.logger.warn({
                message: `Could not look for a member in ${app.name}`,
                context: ChatConnectionsService.name,
                error,
            });
            return undefined;
        }
    }

    private async whoAuthorized(
        app: ChatApp,
        code: string,
        connects: ChatAuthorizationTarget,
    ) {
        try {
            return await app.signIn.finish({
                code,
                connects,
                redirectUri: this.apps.redirectUri(app.platform),
            });
        } catch (error) {
            this.logger.error({
                message: `${app.name} refused an authorization`,
                context: ChatConnectionsService.name,
                error,
            });
            throw new BadGatewayException(
                `${app.name} did not confirm the authorization. Start it again.`,
            );
        }
    }

    private assertMayConnect(member: ConnectingMember, app: ChatApp): void {
        if (!member.mayConnectWorkspace) {
            throw new ForbiddenException(
                `Only an owner of your Kodus organization can connect a ${app.name} ${app.workspaceNoun}.`,
            );
        }
    }
}

export const workspaceOf = (connection: ChatConnection): ChatWorkspace => ({
    id: connection.workspaceId,
    name: connection.workspaceName,
    ...(connection.credential
        ? {
              credential: decrypt(connection.credential),
              kodyId: connection.kodyId,
          }
        : {}),
});

const alreadyConnected = (name: string) =>
    new ConflictException(
        `This workspace is already connected to ${name}. Disconnect it first.`,
    );

const otherOrganization = (name: string) =>
    new ConflictException(
        `${name} is connected to another Kodus organization.`,
    );
