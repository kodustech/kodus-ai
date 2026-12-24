import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';

import type { OperationRequest } from '../services/agents/operations/operation-request';
import {
    PENDING_ACTION_TTL_MS,
    PendingActionModel,
    PendingActionStatus,
} from './schemas/pending-action.model';

export interface PendingAction {
    id: string;
    title: string;
    request: OperationRequest;
    threadId: string;
    teamId?: string;
    expiresAt: Date;
}

/** Who an action was proposed to. */
export interface PendingActionOwner {
    organizationId: string;
    userId: string;
}

@Injectable()
export class PendingActionRepository {
    constructor(
        @InjectModel(PendingActionModel.name)
        private readonly model: Model<PendingActionModel>,
    ) {}

    async create(
        owner: PendingActionOwner,
        action: Pick<
            PendingAction,
            'title' | 'request' | 'threadId' | 'teamId'
        >,
    ): Promise<PendingAction> {
        const doc = await this.model.create({
            ...owner,
            ...action,
            request: JSON.stringify(action.request),
            status: 'pending',
            expiresAt: new Date(Date.now() + PENDING_ACTION_TTL_MS),
        });
        return toAction(doc);
    }

    /**
     * Takes a pending action of this member out of `pending`, once: of two
     * clicks, one gets the action and the other gets null.
     */
    async claim(
        owner: PendingActionOwner,
        id: string,
        to: Extract<PendingActionStatus, 'running' | 'cancelled'>,
    ): Promise<PendingAction | null> {
        if (!isValidObjectId(id)) return null;
        const doc = await this.model
            .findOneAndUpdate(
                {
                    _id: id,
                    organizationId: owner.organizationId,
                    userId: owner.userId,
                    status: 'pending',
                    expiresAt: { $gt: new Date() },
                },
                { $set: { status: to } },
            )
            .exec();
        return doc ? toAction(doc) : null;
    }

    /** What this member was asked to confirm in a thread and still can. */
    async listPending(
        owner: PendingActionOwner,
        threadId: string,
    ): Promise<PendingAction[]> {
        const docs = await this.model
            .find({
                organizationId: owner.organizationId,
                userId: owner.userId,
                threadId,
                status: 'pending',
                expiresAt: { $gt: new Date() },
            })
            .sort({ createdAt: 1 })
            .exec();
        return docs.map(toAction);
    }

    async finish(id: string, status: 'done' | 'failed'): Promise<void> {
        await this.model
            .updateOne({ _id: id, status: 'running' }, { $set: { status } })
            .exec();
    }
}

function toAction(doc: PendingActionModel & { _id: unknown }): PendingAction {
    return {
        id: String(doc._id),
        title: doc.title,
        request: JSON.parse(doc.request) as OperationRequest,
        threadId: doc.threadId,
        teamId: doc.teamId,
        expiresAt: doc.expiresAt,
    };
}
