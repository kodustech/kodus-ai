import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import type { ChatIdentity } from '../chat-channels.types';
import {
    ChatConnectionModel,
    ChatLinkRequestModel,
    ChatMemberModel,
} from './chat-channels.models';

export type ChatConnection = Pick<
    ChatConnectionModel,
    | 'platform'
    | 'workspaceId'
    | 'workspaceName'
    | 'organizationId'
    | 'teamId'
    | 'connectedBy'
>;

export type ChatLinkRequest = Omit<
    ChatLinkRequestModel,
    keyof import('mongoose').Document | 'createdAt' | 'updatedAt'
>;

/** What approving a request adds to it. */
export type ChatLinkApproval = Required<
    Pick<
        ChatLinkRequest,
        'codeHash' | 'userId' | 'organizationId' | 'teamId' | 'connects'
    >
>;

@Injectable()
export class ChatChannelsRepository {
    constructor(
        @InjectModel(ChatConnectionModel.name)
        private readonly connections: Model<ChatConnectionModel>,
        @InjectModel(ChatMemberModel.name)
        private readonly members: Model<ChatMemberModel>,
        @InjectModel(ChatLinkRequestModel.name)
        private readonly requests: Model<ChatLinkRequestModel>,
    ) {}

    async findConnection(
        at: Pick<ChatIdentity, 'platform' | 'workspaceId'>,
    ): Promise<ChatConnection | null> {
        return this.connections
            .findOne({ platform: at.platform, workspaceId: at.workspaceId })
            .lean<ChatConnection>()
            .exec();
    }

    /** Connects it, unless it already is: the connection there now. */
    async connect(connection: ChatConnection): Promise<ChatConnection> {
        const { platform, workspaceId, ...rest } = connection;
        const connectOnce = () =>
            this.connections
                .findOneAndUpdate(
                    { platform, workspaceId },
                    { $setOnInsert: rest },
                    { upsert: true, returnDocument: 'after' },
                )
                .lean<ChatConnection>()
                .exec();
        try {
            return await connectOnce();
        } catch (error) {
            // Two at once: the other one inserted it first.
            if ((error as { code?: number }).code !== 11000) throw error;
            return connectOnce();
        }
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
            .lean<ChatMemberModel>()
            .exec();
        return member?.userId ?? null;
    }

    async linkMember(
        who: ChatIdentity,
        organizationId: string,
        userId: string,
    ): Promise<void> {
        await this.members
            .updateOne(
                {
                    platform: who.platform,
                    chatUserId: who.userId,
                    organizationId,
                },
                { $set: { chatUserName: who.userName, userId } },
                { upsert: true },
            )
            .exec();
    }

    async createRequest(request: ChatLinkRequest): Promise<void> {
        await this.requests.create(request);
    }

    async findRequest(tokenHash: string): Promise<ChatLinkRequest | null> {
        return this.requests
            .findOne({ tokenHash, expiresAt: { $gt: new Date() } })
            .lean<ChatLinkRequest>()
            .exec();
    }

    /** Approves a request nobody approved yet. False when there is none. */
    async approveRequest(
        tokenHash: string,
        approval: ChatLinkApproval,
    ): Promise<boolean> {
        const { matchedCount } = await this.requests
            .updateOne(
                {
                    tokenHash,
                    codeHash: { $exists: false },
                    expiresAt: { $gt: new Date() },
                },
                { $set: approval },
            )
            .exec();
        return matchedCount === 1;
    }

    /** Takes the approved request this person's code opens, once. */
    async takeApproved(
        who: ChatIdentity,
        codeHash: string,
    ): Promise<(ChatLinkRequest & ChatLinkApproval) | null> {
        return this.requests
            .findOneAndDelete({
                codeHash,
                platform: who.platform,
                chatUserId: who.userId,
                workspaceId: who.workspaceId,
                expiresAt: { $gt: new Date() },
            })
            .lean<ChatLinkRequest & ChatLinkApproval>()
            .exec();
    }
}
