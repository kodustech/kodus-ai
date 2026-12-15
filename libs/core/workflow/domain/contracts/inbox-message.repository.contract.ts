/**
 * Intentionally kept broad to avoid leaking infrastructure-only enums into the domain contracts.
 * Concrete implementations typically use a string enum persisted in the DB.
 */
export type InboxStatus = unknown;

export interface InboxHealthStats {
    ready: number;
    processing: number;
    processed: number;
    failed: number;
    oldestProcessing?: Date;
}

/** Who held messages a reclaim is about to take, and since when. */
export interface StaleInboxHolder {
    /** The worker's hostname: one per ECS task (awsvpc). */
    lockedBy: string;
    count: number;
    oldestLockedAt?: string;
    newestLockedAt?: string;
}

export interface IInboxMessageRepository {
    claim(
        messageId: string,
        consumerId: string,
        lockedBy: string,
        jobId?: string,
        /**
         * Minutes after which a message stuck in PROCESSING can be
         * reclaimed by another worker. Defaults to 150 (2.5h) — appropriate
         * for long-running workflows like code review (2h + margin).
         * Pass a smaller value for short jobs (e.g. AST build at ~30min)
         * so a hard worker crash doesn't block retries for hours.
         */
        claimTimeoutMinutes?: number,
    ): Promise<unknown | null>;
    findByConsumerAndMessageId(
        consumerId: string,
        messageId: string,
    ): Promise<{ status: InboxStatus } | null>;
    markAsProcessed(messageId: string, consumerId: string): Promise<void>;
    releaseLock(
        messageId: string,
        consumerId: string,
        lastError?: string,
    ): Promise<void>;
    completeIfHeldBy(
        messageId: string,
        consumerId: string,
        lockedBy: string,
    ): Promise<void>;
    releaseIfHeldBy(
        messageId: string,
        consumerId: string,
        lockedBy: string,
    ): Promise<void>;
    /**
     * Refreshes `lockedAt` while this holder still has the message in
     * PROCESSING. Returns false when the claim was stolen or completed,
     * so the caller can stop work.
     */
    heartbeat(
        messageId: string,
        consumerId: string,
        lockedBy: string,
    ): Promise<boolean>;
    reclaimStaleMessages(olderThan: Date): Promise<number>;
    reclaimStaleMessagesByConsumer(
        consumerId: string,
        olderThan: Date,
    ): Promise<number>;
    staleHoldersByConsumer(
        consumerId: string,
        olderThan: Date,
    ): Promise<StaleInboxHolder[]>;
    /**
     * Releases every PROCESSING lock held by the given instance (hostname).
     * Used during graceful shutdown so new workers can reclaim the messages
     * immediately instead of waiting for the reaper timeout.
     */
    releaseAllByInstance(lockedBy: string): Promise<number>;
    deleteProcessedOlderThan(date: Date): Promise<number>;
    /**
     * Deletes messages that never reached PROCESSED, last touched and last
     * due before `date`. Nothing claims them again by then, and while they
     * stay the job they point to can never be deleted.
     */
    deleteUnprocessedOlderThan(date: Date): Promise<number>;
    getHealthStats(): Promise<InboxHealthStats>;
}

export const INBOX_MESSAGE_REPOSITORY_TOKEN = Symbol.for(
    'InboxMessageRepository',
);
