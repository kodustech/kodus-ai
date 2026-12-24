import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

import { CoreDocument } from '@libs/core/infrastructure/repositories/model/mongodb';

import type { ChatPlatform } from '../chat-channels.types';

/** How long a link and the code it gives are good for. */
export const LINK_REQUEST_TTL_MS = 15 * 60 * 1000;

/** The Kodus workspace a chat workspace talks to. */
@Schema({
    collection: 'kodus_chat_connections',
    timestamps: true,
    autoIndex: true,
})
export class ChatConnectionModel extends CoreDocument {
    @Prop({ type: String, required: true })
    platform: ChatPlatform;

    @Prop({ type: String, required: true })
    workspaceId: string;

    @Prop({ type: String, required: true })
    workspaceName: string;

    @Prop({ type: String, required: true })
    organizationId: string;

    @Prop({ type: String, required: true })
    teamId: string;

    /** Who connected it. */
    @Prop({ type: String, required: true })
    connectedBy: string;
}

export const ChatConnectionSchema =
    SchemaFactory.createForClass(ChatConnectionModel);
// One Kodus workspace per chat workspace: dropping this index is what allows
// several later, with the rows already there unchanged.
ChatConnectionSchema.index(
    { platform: 1, workspaceId: 1 },
    { name: 'uniq_workspace', unique: true },
);

/** Which member of an organization a chat user is. */
@Schema({
    collection: 'kodus_chat_members',
    timestamps: true,
    autoIndex: true,
})
export class ChatMemberModel extends CoreDocument {
    @Prop({ type: String, required: true })
    platform: ChatPlatform;

    @Prop({ type: String, required: true })
    chatUserId: string;

    @Prop({ type: String, required: true })
    chatUserName: string;

    @Prop({ type: String, required: true })
    organizationId: string;

    @Prop({ type: String, required: true })
    userId: string;
}

export const ChatMemberSchema = SchemaFactory.createForClass(ChatMemberModel);
ChatMemberSchema.index(
    { platform: 1, chatUserId: 1, organizationId: 1 },
    { name: 'uniq_member', unique: true },
);

/**
 * A chat user asking to be recognized. The link opens it in Kodus, where a
 * signed-in member approves it and gets a code; only the chat user it was
 * made for can hand that code back. Both sides are proven: a link sent to
 * someone else is worth nothing without the code they were shown.
 */
@Schema({
    collection: 'kodus_chat_link_requests',
    timestamps: true,
    autoIndex: true,
})
export class ChatLinkRequestModel extends CoreDocument {
    @Prop({ type: String, required: true })
    tokenHash: string;

    @Prop({ type: String, required: true })
    platform: ChatPlatform;

    @Prop({ type: String, required: true })
    chatUserId: string;

    @Prop({ type: String, required: true })
    chatUserName: string;

    @Prop({ type: String, required: true })
    workspaceId: string;

    @Prop({ type: String, required: true })
    workspaceName: string;

    /** Whether they administer the chat workspace, so may connect it. */
    @Prop({ type: Boolean, required: true })
    managesWorkspace: boolean;

    @Prop({ type: Date, required: true })
    expiresAt: Date;

    // Set when a member approves it.
    @Prop({ type: String, required: false })
    codeHash?: string;

    @Prop({ type: String, required: false })
    userId?: string;

    @Prop({ type: String, required: false })
    organizationId?: string;

    @Prop({ type: String, required: false })
    teamId?: string;

    /** Whether the member may connect a chat workspace to Kodus. */
    @Prop({ type: Boolean, required: false })
    connects?: boolean;
}

export const ChatLinkRequestSchema =
    SchemaFactory.createForClass(ChatLinkRequestModel);
ChatLinkRequestSchema.index(
    { tokenHash: 1 },
    { name: 'uniq_token', unique: true },
);
ChatLinkRequestSchema.index(
    { expiresAt: 1 },
    { name: 'ttl_expiresAt', expireAfterSeconds: 0 },
);

export const CHAT_CHANNELS_MODELS = [
    { name: ChatConnectionModel.name, schema: ChatConnectionSchema },
    { name: ChatMemberModel.name, schema: ChatMemberSchema },
    { name: ChatLinkRequestModel.name, schema: ChatLinkRequestSchema },
];
