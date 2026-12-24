import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

import { CoreDocument } from '@libs/core/infrastructure/repositories/model/mongodb';

export type PendingActionStatus =
    'pending' | 'running' | 'done' | 'failed' | 'cancelled';

/** How long the member has to answer. */
export const PENDING_ACTION_TTL_MS = 15 * 60 * 1000;

/** Answered or not, the record is kept this long. */
const RECORD_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * A change Kody proposed in a conversation, held whole until the member it was
 * proposed to confirms or cancels it. What is stored is what runs.
 */
@Schema({
    collection: 'kodus_agent_pending_actions',
    timestamps: true,
    autoIndex: true,
})
export class PendingActionModel extends CoreDocument {
    @Prop({ type: String, required: true })
    organizationId: string;

    /** The only one who can answer it. */
    @Prop({ type: String, required: true })
    userId: string;

    @Prop({ type: String, required: true })
    threadId: string;

    @Prop({ type: String, required: false })
    teamId?: string;

    @Prop({ type: String, required: true })
    title: string;

    /**
     * The call as JSON text: a body may hold keys Mongo gives a meaning to
     * (`$`, `.`), and the text is what was shown.
     */
    @Prop({ type: String, required: true })
    request: string;

    @Prop({ type: String, required: true, default: 'pending' })
    status: PendingActionStatus;

    @Prop({ type: Date, required: true })
    expiresAt: Date;
}

export const PendingActionSchema =
    SchemaFactory.createForClass(PendingActionModel);

PendingActionSchema.index(
    { createdAt: 1 },
    {
        name: 'ttl_createdAt',
        expireAfterSeconds: RECORD_TTL_SECONDS,
        background: true,
    },
);

/** What waits for an answer in a thread, read at each of its messages. */
PendingActionSchema.index(
    { threadId: 1, status: 1 },
    { name: 'threadId_status', background: true },
);

export const PendingActionModelInstance = {
    name: PendingActionModel.name,
    schema: PendingActionSchema,
};
