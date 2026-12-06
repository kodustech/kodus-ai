/** A cell (or the hub replica that holds it) is out of reach for this call: a lost round, never a failed Run by itself. */
export class CellUnavailableError extends Error {
    readonly code: string = 'cell_unavailable';
}

/**
 * The hub did not answer: the connection was refused, dropped or timed out
 * (a replica restarting). An idempotent call (an acquire by its key) may ask
 * again; the cell keeps preparing a claim it was asked for.
 */
export class HubUnreachableError extends CellUnavailableError {}

/**
 * The cell directory found no host connected for the organization at all
 * (reserveCell null): on a claim's first ask the Run ends at once with the
 * cell_unavailable card (capacity-wait.ts); while it waits for room, a pause
 * (a hub restarting drops its cells for a moment).
 */
export class NoCellConnectedError extends CellUnavailableError {}

/** Release was acknowledged; authoritative cell absence is still required. */
export class MemberCleanupPendingError extends CellUnavailableError {
    readonly code = 'member_cleanup_pending';
    constructor() {
        super('member_cleanup_pending');
    }
}

/** The hub answered 404: it does not know what the call names (yet). Same message as any other non-2xx answer. */
export class HubNotFound extends Error {}

/** The hub refused an internal request with a structured 409 response. */
export class HubRefused extends Error {
    constructor(readonly body: { code: string; message: string }) {
        super(`${body.code}: ${body.message}`);
    }
}

/**
 * Workflow control errors (DBOS cancellation, a stale owner's conflict) must
 * reach DBOS untouched. Lives in shared so hub code and the degrade helpers can
 * ask the same question; worker/workflow-cancellation.ts re-exports it.
 */
export const isCancellation = (error: unknown): boolean => {
    const names = [(error as Error)?.name, (error as { constructor?: { name?: string } })?.constructor?.name];
    return names.some((name) => /Cancel/.test(name ?? '') || name === 'DBOSWorkflowConflictError');
};

/** The error a stopped Run's round throws: named so isCancellation recognizes it, whatever the signal's own reason was. */
export class RunStoppedError extends Error {
    constructor() {
        super('the Run was stopped');
        this.name = 'RunCancelledError';
    }
}

/**
 * Throws the cancellation when the Run's signal (read now: DBOS gives the running step's) has aborted. Called before
 * every call to the machine and on every try of a ready wait, so a stopped Run's in-flight round writes nothing more.
 */
export function throwIfStopped(signal: (() => AbortSignal | undefined) | undefined): void {
    const s = signal?.();
    if (!s?.aborted) return;
    throw isCancellation(s.reason) ? s.reason : new RunStoppedError();
}
