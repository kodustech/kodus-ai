import { OutboxMessage } from '../interfaces/outbox-message.interface';

export interface IOutboxMessageRepository {
    create(message: OutboxMessage, transactionManager?: unknown): Promise<any>;
    /** Every row commits together; an error leaves no message of this batch visible to the relay. */
    createBatch(messages: OutboxMessage[]): Promise<any[]>;
    createMany(
        messages: OutboxMessage[],
        transactionManager?: unknown,
    ): Promise<any[]>;
    claimBatch(limit: number, lockedBy: string): Promise<any[]>;
    markAsSent(messageId: string): Promise<void>;
    markAsFailed(
        messageId: string,
        error: string,
        nextAttemptAt: Date,
    ): Promise<void>;
    markAsPermanentlyFailed(messageId: string, error: string): Promise<void>;
    reclaimStaleMessages(olderThan: Date): Promise<number>;
    deleteProcessedOlderThan(date: Date): Promise<number>;
    /**
     * Deletes messages that were never sent, last touched and last due
     * before `date`. While they stay the job they point to can never be
     * deleted.
     */
    deleteUnsentOlderThan(date: Date): Promise<number>;
}

export const OUTBOX_MESSAGE_REPOSITORY_TOKEN = Symbol.for(
    'OutboxMessageRepository',
);
