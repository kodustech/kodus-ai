import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

import { CoreDocument } from '@libs/core/infrastructure/repositories/model/mongodb';

import type { ChatDestination } from '@libs/notifications/domain/contracts/chat-notices.contract';

import type { ChatPlace } from '../chat-app';
import type { ChatPlatform } from '../chat-channels.types';

export type ChatAuthorizationTarget = 'workspace' | 'account';

/** How long someone has to come back from authorizing. */
export const AUTHORIZATION_TTL_MS = 15 * 60 * 1000;

/** How long a notice can be answered with Kody knowing what it said. */
const NOTICE_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Where someone chose an event to go, instead of its default. */
export interface ChatNoticeRoute {
    event: string;
    to: ChatDestination;
    /** Another channel than the one of the connection. */
    channel?: ChatPlace;
}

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

    /** Encrypted. Only where each chat workspace has its own (Slack). */
    @Prop({ type: String })
    credential?: string;

    /** Kody's own user there. */
    @Prop({ type: String })
    kodyId?: string;

    /** Where Kody posts notices. Until someone picks it, there are none. */
    @Prop({ type: Object })
    noticeChannel?: ChatPlace;

    @Prop({ type: [Object], default: undefined })
    noticeRoutes?: ChatNoticeRoute[];
}

export const ChatConnectionSchema =
    SchemaFactory.createForClass(ChatConnectionModel);
// One Kodus workspace per chat workspace: dropping this index is what allows
// several later, with the rows already there unchanged.
ChatConnectionSchema.index(
    { platform: 1, workspaceId: 1 },
    { name: 'uniq_workspace', unique: true },
);
ChatConnectionSchema.index(
    { platform: 1, teamId: 1 },
    { name: 'uniq_team', unique: true },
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

/** Where an owner can say who a member is. */
export type AccountSource = 'git' | ChatPlatform;

/**
 * Who an owner says a member is, to send them what is theirs. It never lets
 * anyone act as the member: for that they connect the account themselves.
 */
@Schema({
    collection: 'kodus_chosen_accounts',
    timestamps: true,
    autoIndex: true,
})
export class ChosenAccountModel extends CoreDocument {
    @Prop({ type: String, required: true })
    organizationId: string;

    @Prop({ type: String, required: true })
    userId: string;

    @Prop({ type: String, required: true })
    source: AccountSource;

    /** The chat workspace it is in. Empty for Git. */
    @Prop({ type: String, default: '' })
    workspaceId: string;

    @Prop({ type: String, required: true })
    accountId: string;

    @Prop({ type: String, required: true })
    accountName: string;

    @Prop({ type: String, required: true })
    chosenBy: string;
}

export const ChosenAccountSchema =
    SchemaFactory.createForClass(ChosenAccountModel);
ChosenAccountSchema.index(
    { organizationId: 1, source: 1, workspaceId: 1, accountId: 1 },
    { name: 'uniq_account', unique: true },
);
ChosenAccountSchema.index(
    { organizationId: 1, source: 1, workspaceId: 1, userId: 1 },
    { name: 'uniq_member', unique: true },
);

/**
 * A member who left Kodus to authorize us in the chat platform and has not
 * come back yet. Only they can finish it, once: an authorization started by one person
 * is never completed in the session of another.
 */
@Schema({
    collection: 'kodus_chat_authorizations',
    timestamps: true,
    autoIndex: true,
})
export class ChatAuthorizationModel extends CoreDocument {
    /** The `state` the platform hands back, hashed. */
    @Prop({ type: String, required: true })
    stateHash: string;

    @Prop({ type: String, required: true })
    platform: ChatPlatform;

    /** Connecting the chat workspace, or only this person's account. */
    @Prop({ type: String, required: true })
    connects: ChatAuthorizationTarget;

    @Prop({ type: String, required: true })
    organizationId: string;

    @Prop({ type: String, required: true })
    teamId: string;

    @Prop({ type: String, required: true })
    userId: string;

    @Prop({ type: Date, required: true })
    expiresAt: Date;
}

export const ChatAuthorizationSchema = SchemaFactory.createForClass(
    ChatAuthorizationModel,
);
ChatAuthorizationSchema.index(
    { stateHash: 1 },
    { name: 'uniq_state', unique: true },
);
ChatAuthorizationSchema.index(
    { expiresAt: 1 },
    { name: 'ttl_expiresAt', expireAfterSeconds: 0 },
);

/** A notice Kody posted, to know what an answer to it is about. */
@Schema({
    collection: 'kodus_chat_notices',
    timestamps: true,
    autoIndex: true,
})
export class ChatNoticeModel extends CoreDocument {
    @Prop({ type: String, required: true })
    platform: ChatPlatform;

    @Prop({ type: String, required: true })
    workspaceId: string;

    @Prop({ type: String, required: true })
    channelId: string;

    @Prop({ type: String, required: true })
    messageId: string;

    @Prop({ type: String, required: true })
    organizationId: string;

    @Prop({ type: String, required: true })
    title: string;

    @Prop({ type: String })
    body?: string;

    @Prop({ type: String })
    url?: string;
}

export const ChatNoticeSchema = SchemaFactory.createForClass(ChatNoticeModel);
ChatNoticeSchema.index(
    { platform: 1, channelId: 1, messageId: 1 },
    { name: 'uniq_message', unique: true },
);
ChatNoticeSchema.index(
    { platform: 1, channelId: 1, createdAt: -1 },
    { name: 'latest_in_channel' },
);
ChatNoticeSchema.index(
    { createdAt: 1 },
    { name: 'ttl_createdAt', expireAfterSeconds: NOTICE_TTL_SECONDS },
);

export const CHAT_CHANNELS_MODELS = [
    { name: ChatConnectionModel.name, schema: ChatConnectionSchema },
    { name: ChatMemberModel.name, schema: ChatMemberSchema },
    { name: ChosenAccountModel.name, schema: ChosenAccountSchema },
    { name: ChatAuthorizationModel.name, schema: ChatAuthorizationSchema },
    { name: ChatNoticeModel.name, schema: ChatNoticeSchema },
];
