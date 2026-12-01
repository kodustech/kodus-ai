import type { GateStep } from '@libs/runtime/gate';

// A side whose app never answers after its reset (a heavy app that dies at boot and
// stays down): every further round costs a reset and a whole ready wait and measures
// nothing. The decision reads only the recorded gate steps (durable step results),
// never process memory, so a resumed workflow decides the same.

/** Consecutive rounds of a side that must end unanswered before the replay stops (across probes). */
export const UNREACHABLE_ROUNDS = 2;

export interface UnreachableSide {
    side: 'base' | 'pr';
    rounds: number;
    /** What the cell read of the service that exited, from the last such round. */
    exited?: NonNullable<GateStep['exited']>;
}

/**
 * A round that got no answer after its reset (its reset itself worked): the link was lost or the machine did not answer, and the ready check never saw the
 * app answer. An OOM or a crash the cell reported is not this: that is the machine the PR took down, which the gate reads
 * (pr_destabilizes_machine), so those rounds keep their own path.
 */
export const unreachableRound = (s: GateStep): boolean =>
    s.afterReset === true && !s.timedOut && s.given === undefined && s.vmHealth !== 'oom' && s.vmHealth !== 'crashed' && (s.transport === 'lost' || s.vmHealth !== 'ok') && s.readyStatus === undefined;

/**
 * The first side (base first) whose last UNREACHABLE_ROUNDS recorded rounds are all unreachable.
 * `steps` are in the order they were recorded, across probes; a round that answered ends a side's run.
 */
export function unreachableSideOf(steps: readonly GateStep[]): UnreachableSide | undefined {
    for (const side of ['base', 'pr'] as const) {
        let rounds = 0;
        let exited: GateStep['exited'];
        for (const s of steps.filter((x) => x.side === side)) {
            if (!unreachableRound(s)) {
                rounds = 0;
                exited = undefined;
                continue;
            }
            rounds++;
            exited = s.exited ?? exited;
        }
        if (rounds >= UNREACHABLE_ROUNDS) return { side, rounds, ...(exited ? { exited } : {}) };
    }
    return undefined;
}

/** What the Run says when it stops: the side named, never the PR's regression, with the service's exit and log when the cell read one. */
export function unreachableReason(u: UnreachableSide, clean: (text: string) => string = (t) => t): string {
    const who = u.side === 'pr' ? "the PR's app" : "main's app";
    const head = `${who} did not answer again after its reset (${u.rounds} rounds in a row); not attributed to the PR`;
    if (!u.exited) return head;
    const tail = u.exited.logTail.slice(-5).join('\n');
    return clean(`${head}. ${u.exited.name} exited with code ${u.exited.exitCode}${tail ? `. Last log lines:\n${tail}` : ''}`).slice(0, 1_500);
}
