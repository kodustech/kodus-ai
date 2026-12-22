import type { RunQueueWait } from '@libs/runtime/run/run-projection';

// The line in front of the Runs queue (non-durable path). DBOS dispatches a partitioned queue's heads
// visiting the partitions in a random order on every poll (wfqueue.js `shuffled`), and an enqueue
// `priority` orders only within one partition: under a full global limit, a freed slot went to any
// org, so in a burst the oldest Runs could wait the longest and time out. Every Run is therefore
// enqueued held (DBOS DELAYED for its whole queue budget) and released here, oldest first, while
// the queue's global and per-org limits have room. DBOS still enforces both limits on what is
// released; the line only decides the order.

/** One workflow of the Runs queue as DBOS lists it. */
export interface QueueLineEntry {
    workflowID: string;
    /** The queue partition key (the org); absent counts as a partition of its own. */
    organizationId?: string;
    createdAt: number;
    status: string;
    delayUntilEpochMS?: number;
}

export interface QueueLineLimits {
    /** RUNTIME_GLOBAL_CONCURRENCY. */
    global: number;
    /** RUNTIME_ORG_CONCURRENCY. */
    perOrg: number;
}

/** DELAYED with its delay still ahead: waiting in the line. Anything else listed holds (or is about to hold) a slot. */
const isHeld = (e: QueueLineEntry, now: number) => e.status === 'DELAYED' && (e.delayUntilEpochMS ?? 0) > now;
const orgOf = (e: QueueLineEntry) => e.organizationId ?? `workflow:${e.workflowID}`;

/**
 * The held Runs to release now, oldest first: a Run whose org is at its cap is passed over for the
 * next oldest of another org. Running (PENDING), released (ENQUEUED, or DELAYED whose delay passed)
 * Runs count against both limits. Ties of enqueue time break by workflow id, so every replica
 * computes the same answer.
 */
export function releasableRuns(entries: QueueLineEntry[], limits: QueueLineLimits, now: number): string[] {
    const { perOrg, occupied } = slotsInUse(entries, now);
    let room = limits.global - occupied;
    const line = entries.filter((e) => isHeld(e, now)).sort((a, b) => a.createdAt - b.createdAt || (a.workflowID < b.workflowID ? -1 : a.workflowID > b.workflowID ? 1 : 0));
    const out: string[] = [];
    for (const e of line) {
        if (room <= 0) break;
        const org = orgOf(e);
        if ((perOrg.get(org) ?? 0) >= limits.perOrg) continue;
        out.push(e.workflowID);
        perOrg.set(org, (perOrg.get(org) ?? 0) + 1);
        room--;
    }
    return out;
}

/** The slots the listed Runs hold: every Run not held in the line, in all and per org. */
function slotsInUse(entries: QueueLineEntry[], now: number): { perOrg: Map<string, number>; occupied: number } {
    const perOrg = new Map<string, number>();
    let occupied = 0;
    for (const e of entries) {
        if (isHeld(e, now)) continue;
        occupied++;
        perOrg.set(orgOf(e), (perOrg.get(orgOf(e)) ?? 0) + 1);
    }
    return { perOrg, occupied };
}

/**
 * Why each held Run the pass did not release still waits, by workflow id, counting the Runs it released
 * (`released`, from releasableRuns on the same entries) as holding their slots. releasableRuns passes over
 * a Run only when its org is at its cap, and stops when the global slots run out: a held Run whose org has
 * room waits for the global limit.
 */
export function queueWaits(entries: QueueLineEntry[], limits: QueueLineLimits, now: number, released: readonly string[]): Map<string, RunQueueWait> {
    const { perOrg } = slotsInUse(entries, now);
    const out = new Map<string, RunQueueWait>();
    const gone = new Set(released);
    const held = entries.filter((e) => isHeld(e, now));
    for (const e of held) if (gone.has(e.workflowID)) perOrg.set(orgOf(e), (perOrg.get(orgOf(e)) ?? 0) + 1);
    for (const e of held) {
        if (gone.has(e.workflowID)) continue;
        const running = perOrg.get(orgOf(e)) ?? 0;
        out.set(e.workflowID, running >= limits.perOrg ? { limit: 'organization', running, max: limits.perOrg } : { limit: 'global', max: limits.global });
    }
    return out;
}
