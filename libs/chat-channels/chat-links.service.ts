import { createHash, randomBytes, randomInt } from 'node:crypto';

import {
    ConflictException,
    ForbiddenException,
    GoneException,
    Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { ChatIdentity, ChatWorkspace } from './chat-channels.types';
import { LINK_REQUEST_TTL_MS } from './persistence/chat-channels.models';
import {
    ChatChannelsRepository,
    ChatLinkRequest,
} from './persistence/chat-channels.repository';

/** The signed-in member who opened a link. */
export interface LinkingMember {
    userId: string;
    organizationId: string;
    /** Whether their role may connect Kodus to a chat workspace. */
    mayConnect: boolean;
}

/** What the link page shows before the member approves. */
export interface LinkRequestView {
    platform: string;
    chatUserName: string;
    workspaceName: string;
    /** Approving also connects the chat workspace to Kodus. */
    connectsWorkspace: boolean;
}

/** No 0/O, 1/I/L: people read these off a screen. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
const CODE_PATTERN = new RegExp(
    `^\\W*KODY-([${CODE_ALPHABET}]{${CODE_LENGTH}})\\W*$`,
    'i',
);

const sha256 = (value: string) =>
    createHash('sha256').update(value).digest('hex');

/** Ties a person in chat to a member of Kodus (see ChatLinkRequestModel). */
@Injectable()
export class ChatLinksService {
    constructor(
        private readonly repository: ChatChannelsRepository,
        private readonly config: ConfigService,
    ) {}

    /** The address that starts linking this person. */
    async invite(who: ChatIdentity, workspace: ChatWorkspace): Promise<string> {
        const token = randomBytes(24).toString('base64url');
        await this.repository.createRequest({
            tokenHash: sha256(token),
            platform: who.platform,
            chatUserId: who.userId,
            chatUserName: who.userName,
            workspaceId: who.workspaceId,
            workspaceName: workspace.name,
            managesWorkspace: workspace.managedByUser,
            expiresAt: new Date(Date.now() + LINK_REQUEST_TTL_MS),
        });
        const url = new URL('/chat/link', this.webAddress());
        url.searchParams.set('token', token);
        return url.toString();
    }

    async view(token: string, member: LinkingMember): Promise<LinkRequestView> {
        const { request, connectsWorkspace } = await this.open(token, member);
        return {
            platform: request.platform,
            chatUserName: request.chatUserName,
            workspaceName: request.workspaceName,
            connectsWorkspace,
        };
    }

    /** The code the person has to send in chat to finish. */
    async approve(
        token: string,
        member: LinkingMember,
        teamId: string,
    ): Promise<string> {
        await this.open(token, member);
        const code = Array.from(
            { length: CODE_LENGTH },
            () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
        ).join('');
        const approved = await this.repository.approveRequest(sha256(token), {
            codeHash: sha256(code),
            userId: member.userId,
            organizationId: member.organizationId,
            teamId,
            connects: member.mayConnect,
        });
        if (!approved) throw expired();
        return `KODY-${code}`;
    }

    /**
     * Finishes linking when the message is a code. Null when it is not one:
     * the message is for Kody.
     */
    async redeem(
        who: ChatIdentity,
        text: string,
    ): Promise<'linked' | 'refused' | null> {
        const code = CODE_PATTERN.exec(text)?.[1];
        if (!code) return null;

        const request = await this.repository.takeApproved(
            who,
            sha256(code.toUpperCase()),
        );
        if (!request) return 'refused';

        const connection =
            request.connects && request.managesWorkspace
                ? await this.repository.connect({
                      platform: who.platform,
                      workspaceId: who.workspaceId,
                      workspaceName: request.workspaceName,
                      organizationId: request.organizationId,
                      teamId: request.teamId,
                      connectedBy: request.userId,
                  })
                : await this.repository.findConnection(who);
        // Connected to another organization since the link was opened.
        if (connection?.organizationId !== request.organizationId) {
            return 'refused';
        }
        await this.repository.linkMember(
            who,
            request.organizationId,
            request.userId,
        );
        return 'linked';
    }

    /** The request behind a token, if this member may approve it. */
    private async open(
        token: string,
        member: LinkingMember,
    ): Promise<{ request: ChatLinkRequest; connectsWorkspace: boolean }> {
        const request = await this.repository.findRequest(sha256(token));
        if (!request || request.codeHash) throw expired();

        const connection = await this.repository.findConnection(request);
        if (connection) {
            if (connection.organizationId !== member.organizationId) {
                throw new ConflictException(
                    `${request.workspaceName} is connected to another Kodus organization.`,
                );
            }
            return { request, connectsWorkspace: false };
        }
        if (!request.managesWorkspace) {
            throw new ForbiddenException(
                `${request.workspaceName} is not connected to Kodus yet. Someone who manages the server has to talk to Kody first.`,
            );
        }
        if (!member.mayConnect) {
            throw new ForbiddenException(
                `${request.workspaceName} is not connected to Kodus yet. An owner of your Kodus organization has to connect it.`,
            );
        }
        return { request, connectsWorkspace: true };
    }

    private webAddress(): string {
        // Self-hosted installs set NEXTAUTH_URL, cloud sets API_FRONTEND_URL.
        const address =
            this.config.get<string>('API_FRONTEND_URL') ||
            this.config.get<string>('NEXTAUTH_URL');
        if (!address) {
            throw new Error(
                'Neither API_FRONTEND_URL nor NEXTAUTH_URL is configured: one is needed to link people in chat.',
            );
        }
        return address;
    }
}

const expired = () =>
    new GoneException(
        'This link has expired or was already used. Talk to Kody again to get a new one.',
    );
