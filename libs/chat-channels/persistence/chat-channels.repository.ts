import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import type { ChatPlace, ChatPosition } from '../chat-app';
import type { ChatIdentity, ChatPlatform } from '../chat-channels.types';
import {
    ChatAuthorizationModel,
    ChatConnectionModel,
    ChatMemberModel,
    ChatNoticeModel,
    type ChatNoticeRoute,
} from './chat-channels.models';

export type ChatConnection = Pick<
    ChatConnectionModel,
    | 'platform'
    | 'workspaceId'
    | 'workspaceName'
    | 'organizationId'
    | 'teamId'
    | 'connectedBy'
    | 'credential'
    | 'kodyId'
    | 'noticeChannel'
    | 'noticeRoutes'
>;

export type PostedNotice = Pick<
    ChatNoticeModel,
    | 'platform'
    | 'workspaceId'
    | 'channelId'
    | 'messageId'
    | 'organizationId'
    | 'title'
    | 'body'
    | 'url'
> & { createdAt?: Date };

export type ChatMember = Pick<
    ChatMemberModel,
    'platform' | 'chatUserId' | 'chatUserName' | 'organizationId' | 'userId'
>;

export type ChatAuthorization = Pick<
    ChatAuthorizationModel,
    | 'stateHash'
    | 'platform'
    | 'connects'
    | 'organizationId'
    | 'teamId'
    | 'userId'
    | 'expiresAt'
>;

@Injectable()
export class ChatChannelsRepository {
    constructor(
        @InjectModel(ChatConnectionModel.name)
        private readonly connections: Model<ChatConnectionModel>,
        @InjectModel(ChatMemberModel.name)
        private readonly members: Model<ChatMemberModel>,
        @InjectModel(ChatAuthorizationModel.name)
        private readonly authorizations: Model<ChatAuthorizationModel>,
        @InjectModel(ChatNoticeModel.name)
        private readonly notices: Model<ChatNoticeModel>,
    ) {}

    async findConnection(
        platform: ChatPlatform,
        workspaceId: string,
    ): Promise<ChatConnection | null> {
        return this.connections
            .findOne({ platform, workspaceId })
            .lean<ChatConnection>()
            .exec();
    }

    async findTeamConnection(
        platform: ChatPlatform,
        organizationId: string,
        teamId: string,
    ): Promise<ChatConnection | null> {
        return this.connections
            .findOne({ platform, organizationId, teamId })
            .lean<ChatConnection>()
            .exec();
    }

    /**
     * Connects it, unless it already is: the connection there now. The same
     * one again renews its credential.
     */
    async connect(connection: ChatConnection): Promise<ChatConnection> {
        const { platform, workspaceId, ...rest } = connection;
        const { organizationId, teamId, credential, kodyId } = connection;
        const connectOnce = () =>
            this.connections
                .findOneAndUpdate(
                    { platform, workspaceId },
                    { $setOnInsert: rest },
                    { upsert: true, returnDocument: 'after' },
                )
                .lean<ChatConnection>()
                .exec();
        const connected = await connectOnce().catch((error) => {
            // Two at once: the other one inserted it first.
            if ((error as { code?: number }).code !== 11000) throw error;
            return connectOnce();
        });
        if (credential) {
            await this.connections
                .updateOne(
                    { platform, workspaceId, organizationId, teamId },
                    { $set: { credential, kodyId } },
                )
                .exec();
        }
        return connected;
    }

    async disconnect(
        platform: ChatPlatform,
        organizationId: string,
        teamId: string,
    ): Promise<ChatConnection | null> {
        return this.connections
            .findOneAndDelete({ platform, organizationId, teamId })
            .lean<ChatConnection>()
            .exec();
    }

    /** The Kodus user this person is in the organization. */
    async findMember(
        who: Pick<ChatIdentity, 'platform' | 'userId'>,
        organizationId: string,
    ): Promise<string | null> {
        const member = await this.members
            .findOne({
                platform: who.platform,
                chatUserId: who.userId,
                organizationId,
            })
            .lean<ChatMember>()
            .exec();
        return member?.userId ?? null;
    }

    async findAccount(
        platform: ChatPlatform,
        organizationId: string,
        userId: string,
    ): Promise<ChatMember | null> {
        return this.members
            .findOne({ platform, organizationId, userId })
            .lean<ChatMember>()
            .exec();
    }

    /** Links the account, in place of any other this member had there. */
    async linkMember(member: ChatMember): Promise<void> {
        const { platform, chatUserId, organizationId, userId } = member;
        await this.members
            .updateOne(
                { platform, chatUserId, organizationId },
                { $set: { chatUserName: member.chatUserName, userId } },
                { upsert: true },
            )
            .exec();
        await this.members
            .deleteMany({
                platform,
                organizationId,
                userId,
                chatUserId: { $ne: chatUserId },
            })
            .exec();
    }

    async unlinkMember(
        platform: ChatPlatform,
        organizationId: string,
        userId: string,
    ): Promise<void> {
        await this.members
            .deleteMany({ platform, organizationId, userId })
            .exec();
    }

    async startAuthorization(authorization: ChatAuthorization): Promise<void> {
        await this.authorizations.create(authorization);
    }

    /** Takes what this member started, once. */
    async takeAuthorization(
        platform: ChatPlatform,
        stateHash: string,
        by: Pick<ChatAuthorization, 'organizationId' | 'userId'>,
    ): Promise<ChatAuthorization | null> {
        return this.authorizations
            .findOneAndDelete({
                platform,
                stateHash,
                organizationId: by.organizationId,
                userId: by.userId,
                expiresAt: { $gt: new Date() },
            })
            .lean<ChatAuthorization>()
            .exec();
    }

    /** The connections of an organization that want notices. */
    async findNoticeConnections(
        organizationId: string,
        teamId?: string,
    ): Promise<ChatConnection[]> {
        return this.connections
            .find({
                organizationId,
                ...(teamId ? { teamId } : {}),
                noticeChannel: { $exists: true },
            })
            .lean<ChatConnection[]>()
            .exec();
    }

    /** Undefined: no more notices. The routes stay for the next channel. */
    async setNoticeChannel(
        { platform, workspaceId }: ChatConnection,
        channel: ChatPlace | undefined,
    ): Promise<void> {
        await this.connections
            .updateOne(
                { platform, workspaceId },
                channel
                    ? { $set: { noticeChannel: channel } }
                    : { $unset: { noticeChannel: 1 } },
            )
            .exec();
    }

    async setNoticeRoutes(
        { platform, workspaceId }: ChatConnection,
        noticeRoutes: ChatNoticeRoute[],
    ): Promise<void> {
        await this.connections
            .updateOne({ platform, workspaceId }, { $set: { noticeRoutes } })
            .exec();
    }

    async saveNotice(notice: PostedNotice): Promise<void> {
        await this.notices.create(notice);
    }

    async findNotice(
        platform: ChatPlatform,
        { channelId, messageId }: ChatPosition,
    ): Promise<PostedNotice | null> {
        return this.notices
            .findOne({ platform, channelId, messageId })
            .lean<PostedNotice>()
            .exec();
    }

    async findLatestNotice(
        platform: ChatPlatform,
        channelId: string,
    ): Promise<PostedNotice | null> {
        return this.notices
            .findOne({ platform, channelId })
            .sort({ createdAt: -1 })
            .lean<PostedNotice>()
            .exec();
    }
}
