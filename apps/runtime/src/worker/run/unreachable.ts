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
    /** The other side was unreachable too: nothing on either side answered. */
    both?: boolean;
    /** What the cell read of the service that exited, from the last such round. */
    exited?: NonNullable<GateStep['exited']>;
}

/**
 * A round that got no answer after its reset (its reset itself worked): the link was lost or the machine did not answer, and the ready check never saw the
 * app answer. A cell that could not be reached (`cellFault`) is the platform's fault, never the app not answering. An OOM or a crash the cell reported is not this: that is the machine the PR took down, which the gate reads
 * (pr_destabilizes_machine), so those rounds keep their own path.
 */
export const unreachableRound = (s: GateStep): boolean =>
    s.afterReset === true && s.cellFault !== true && !s.timedOut && s.given === undefined && s.vmHealth !== 'oom' && s.vmHealth !== 'crashed' && (s.transport === 'lost' || s.vmHealth !== 'ok') && s.readyStatus === undefined;

/** The trailing unreachable rounds of a side, and what the cell read of its exited service. */
function trailing(steps: readonly GateStep[], side: 'base' | 'pr'): { rounds: number; exited?: GateStep['exited'] } {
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
    return { rounds, ...(exited ? { exited } : {}) };
}

/**
 * The side whose last UNREACHABLE_ROUNDS recorded rounds are all unreachable, across probes. Only the base stops the replay:
 * a PR that is lost in every round while the base answers (or answered once in between: one blip of the base is not the base being down)
 * is the gate's pr_destabilizes_machine (run-path.md). `both`: the PR did not answer on its last round either, so nothing answered.
 */
export function unreachableSideOf(steps: readonly GateStep[]): UnreachableSide | undefined {
    const base = trailing(steps, 'base');
    const pr = trailing(steps, 'pr');
    if (base.rounds >= UNREACHABLE_ROUNDS) return { side: 'base', rounds: base.rounds, ...(pr.rounds >= 1 ? { both: true } : {}), ...(base.exited ? { exited: base.exited } : {}) };
    return undefined;
}

/**
 * What the Run says of a side whose service exited after its reset, from the rounds already recorded (each side's last one that
 * carries the cell's read): "the PR's web exited with code 137 after its reset". For the verdicts the gate decides (inconclusive,
 * a machine the PR lost) when the cutoff above did not stop the replay. Undefined when no round recorded an exit.
 */
export function exitedNoteOf(steps: readonly GateStep[], clean: (text: string) => string = (t) => t): string | undefined {
    const notes: string[] = [];
    for (const side of ['pr', 'base'] as const) {
        const last = steps.filter((s) => s.side === side && s.afterReset === true && s.exited).pop();
        if (last?.exited) notes.push(`${side === 'pr' ? "the PR's" : "main's"} ${last.exited.name} exited with code ${last.exited.exitCode} after its reset`);
    }
    return notes.length ? clean(notes.join('; ')).slice(0, 500) : undefined;
}

/** What the Run says when it stops: the side named, never the PR's regression, with the service's exit and log when the cell read one. */
export function unreachableReason(u: UnreachableSide, clean: (text: string) => string = (t) => t): string {
    const what = u.both ? "neither the PR's app nor main's app answered again" : `${u.side === 'pr' ? "the PR's app" : "main's app"} did not answer again`;
    const head = `${what} after its reset (${u.rounds} rounds in a row); not attributed to the PR`;
    if (!u.exited) return head;
    const tail = u.exited.logTail.slice(-5).join('\n');
    return clean(`${head}. ${u.exited.name} exited with code ${u.exited.exitCode}${tail ? `. Last log lines:\n${tail}` : ''}`).slice(0, 1_500);
}
