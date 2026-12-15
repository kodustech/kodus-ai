import { isForkApprovalRequired, publishKey, type RuntimePublishRequested, type RuntimeRunRequested } from '@libs/runtime/run';

// What a Run shows on the PR before its verdict: the comment and the check while it waits in the queue,
// then the check in progress once it boots. Under the keys the later publications replace: the comment's
// `queued` phase is ordered below `booting` (commentOrderOf), and the open check shares the verdict's key,
// whose status only moves forward (queued < in_progress < completed).

/**
 * Whether the Run posts its open states. A simulation posts nothing; an external finding posts its own
 * result only; a fork waiting for a maintainer has its own waiting check (awaiting_approval), which a
 * queued or running check would move back.
 */
export const postsOpenStates = (req: Pick<RuntimeRunRequested, 'trigger' | 'pullRequest'>): boolean =>
    req.trigger !== 'simulate' && req.trigger !== 'external_finding' && !isForkApprovalRequired(req);

/** The check of a Run not finished yet; the product words it (renderBareCheckOutput), never these fields. */
export function openCheckRequest(req: Pick<RuntimeRunRequested, 'runId' | 'attempt' | 'correlationId'>, status: 'queued' | 'in_progress'): RuntimePublishRequested {
    return {
        runId: req.runId,
        attempt: req.attempt,
        kind: 'check',
        key: publishKey(req.runId, req.attempt, 'check'),
        correlationId: req.correlationId,
        check: { status, title: status === 'queued' ? 'Queued' : 'Running', summary: '' },
    };
}

/** The comment and the check a Run posts once it is enqueued. */
export function queuedPublications(req: RuntimeRunRequested): RuntimePublishRequested[] {
    return [
        {
            runId: req.runId,
            attempt: req.attempt,
            kind: 'comment',
            key: publishKey(req.runId, req.attempt, 'comment', 'queued'),
            correlationId: req.correlationId,
            // Not started yet: the request time stands for both.
            progress: { phase: 'queued', requestedAt: req.requestedAt, startedAt: req.requestedAt, ...(req.trigger ? { trigger: req.trigger } : {}) },
        },
        openCheckRequest(req, 'queued'),
    ];
}
