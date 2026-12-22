import { randomUUID } from 'node:crypto';

import type { BusinessValidationOutcome } from '@libs/agents/business-validation/business-validation.types';

/** How a validation started beside a review ended: what it published, or why it failed. */
export type SettledValidation =
    { published: BusinessValidationOutcome } | { failed: Error };

/** The two stages business logic spans, as the timeline and the logs name them (#2747). */
export const BUSINESS_LOGIC_STAGE = 'BusinessLogicValidationStage';
export const BUSINESS_LOGIC_SETTLE_STAGE = 'AwaitBusinessLogicValidationStage';

/**
 * Validations started beside a review, held until that review collects them
 * (#2747). A review runs in one worker process from start to end, so memory is
 * enough: the id travels in the pipeline context.
 */
export class PendingBusinessLogicValidations {
    /**
     * Longer than any review may run (WORKFLOW_QUEUE_CODE_REVIEW_PROCESS_TIMEOUT_MS,
     * 2 h by default): only a validation whose review stopped before collecting
     * it is dropped, never one a slow review is still on its way to.
     */
    static readonly FORGET_AFTER_MS = 3 * 60 * 60_000;

    private readonly pending = new Map<
        string,
        {
            done: Promise<SettledValidation>;
            startedAt: number;
            endedAt?: number;
            gaveUp: AbortController;
        }
    >();

    /**
     * Holds a started validation; the id is what the review keeps to collect
     * it. Given a function, the work gets a signal that fires when the review
     * stops waiting for it, so a late result is never published.
     */
    add(
        work:
            | Promise<SettledValidation>
            | ((gaveUp: AbortSignal) => Promise<SettledValidation>),
    ): string {
        this.forgetAbandoned();
        const id = randomUUID();
        const gaveUp = new AbortController();
        if (typeof work === 'function') {
            work = work(gaveUp.signal);
        }
        const entry: {
            done: Promise<SettledValidation>;
            startedAt: number;
            endedAt?: number;
            gaveUp: AbortController;
        } = {
            startedAt: Date.now(),
            gaveUp,
            done: work.finally(() => {
                entry.endedAt = Date.now();
            }),
        };
        this.pending.set(id, entry);
        return id;
    }

    /**
     * The validation's end, once; `undefined` for an id it doesn't hold.
     * With `waitAtMostMs`, a validation still running by then (a Git
     * provider call that never answers) settles as failed, so the review
     * goes on.
     */
    async take(
        id: string,
        { waitAtMostMs }: { waitAtMostMs?: number } = {},
    ): Promise<SettledValidation | undefined> {
        const entry = this.pending.get(id);
        if (!entry) {
            return undefined;
        }
        let timer: NodeJS.Timeout | undefined;
        try {
            if (waitAtMostMs === undefined) {
                return await entry.done;
            }
            const gaveUp = new Promise<SettledValidation>((resolve) => {
                timer = setTimeout(() => {
                    entry.gaveUp.abort();
                    resolve({
                        failed: new Error(
                            `The business logic validation did not end within ${Math.round(waitAtMostMs / 60_000)} min of the review reaching it`,
                        ),
                    });
                }, waitAtMostMs);
                timer.unref?.();
            });
            return await Promise.race([entry.done, gaveUp]);
        } finally {
            clearTimeout(timer);
            this.pending.delete(id);
        }
    }

    private forgetAbandoned(): void {
        const now = Date.now();
        for (const [id, entry] of this.pending) {
            // Ended and never collected, or still hanging long after any
            // review could be waiting for it.
            const since = entry.endedAt ?? entry.startedAt;
            if (now - since > PendingBusinessLogicValidations.FORGET_AFTER_MS) {
                entry.gaveUp.abort();
                this.pending.delete(id);
            }
        }
    }
}
