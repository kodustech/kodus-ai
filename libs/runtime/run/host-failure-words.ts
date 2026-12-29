// What a user reads when the machine for a Run or a setup could not be started (the fleet's HOST_FAILURES,
// apps/runtime/src/fleet/fleet-store.ts): one plain sentence of what happened, whose move it is, and when running
// it again helps. One table for every reader: the worker's blocker message (hub-environment-runtime.ts
// refusalBlocker), the blocker card (blockers/rules/cell.ts hostUnavailableRule) and the Run's diagnosis
// (run-diagnosis.ts). No pool name, host id or reason code reaches the text; the reason is found again from the
// sentence (hostFailureOfText), and from the `(reason)` older messages carried.

/** The reasons the fleet gives up on a per-run host (apps/runtime/src/fleet/fleet-store.ts HOST_FAILURES is this list). */
export const DIAGNOSIS_HOST_FAILURES = ['pool_gone', 'template_missing', 'token_refused', 'provider_refused', 'provider_unavailable', 'registration_timeout', 'host_lost', 'template_failed', 'template_unavailable', 'cell_crashloop', 'account_too_small'] as const;
export type DiagnosisHostFailure = (typeof DIAGNOSIS_HOST_FAILURES)[number];

/**
 * Whose move it is: `kodus` (nothing to change on the user's side, and running it again fails the same way until Kodus
 * fixes it), `transient` (nothing to change, running it again usually gets past it), `yours` (a change in the
 * environment makes the next one pass).
 */
export type HostFailureSide = 'kodus' | 'transient' | 'yours';

export interface HostFailureWords {
    /** The blocker's message: what happened, in one sentence, ending with whose side it is on. */
    said: string;
    /** The diagnosis's cause, lower case, no full stop. */
    cause: string;
    /** The one action, a sentence. */
    fix: string;
    side: HostFailureSide;
}

const NOTHING_TO_CHANGE = 'there is nothing to change in your repository or your settings';

export const HOST_FAILURE_WORDS: Record<DiagnosisHostFailure, HostFailureWords> = {
    provider_refused: {
        said: `Kodus's machine provider refused to start a machine for this. The problem is on Kodus's side: ${NOTHING_TO_CHANGE}.`,
        cause: "Kodus's machine provider refused to start a machine (a limit of Kodus's provider account, on Kodus's side)",
        fix: 'Nothing to change on your side. Running it again fails the same way until Kodus fixes its provider account: run it again later.',
        side: 'kodus',
    },
    token_refused: {
        said: `A new machine could not join Kodus (a configuration problem on Kodus's side): ${NOTHING_TO_CHANGE}.`,
        cause: "a new machine could not join Kodus (a configuration problem on Kodus's side)",
        fix: 'Nothing to change on your side. Running it again fails the same way until Kodus fixes it: run it again later.',
        side: 'kodus',
    },
    pool_gone: {
        said: `The kind of machine this needs is no longer offered on Kodus's side: ${NOTHING_TO_CHANGE}.`,
        cause: "the kind of machine this needs is no longer offered (on Kodus's side)",
        fix: 'Nothing to change on your side. Running it again fails the same way until Kodus restores it: run it again later.',
        side: 'kodus',
    },
    cell_crashloop: {
        said: `A new machine started, but Kodus's agent on it kept failing (a problem on Kodus's side): ${NOTHING_TO_CHANGE}.`,
        cause: "Kodus's agent on the new machine kept failing at start (on Kodus's side)",
        fix: 'Nothing to change on your side. Run it again later; if it fails the same way, Kodus has to fix it first.',
        side: 'kodus',
    },
    provider_unavailable: {
        said: `Kodus's machine provider had no machine ready in time. This is temporary and on Kodus's side: ${NOTHING_TO_CHANGE}.`,
        cause: "Kodus's machine provider had no machine ready in time (temporary, on Kodus's side)",
        fix: 'Nothing to change on your side: run it again in a few minutes.',
        side: 'transient',
    },
    registration_timeout: {
        said: `A machine started but did not connect to Kodus in time. This is usually temporary and on Kodus's side: ${NOTHING_TO_CHANGE}.`,
        cause: "the machine started but did not connect to Kodus in time (usually temporary, on Kodus's side)",
        fix: 'Nothing to change on your side: run it again.',
        side: 'transient',
    },
    host_lost: {
        said: `The machine stopped while it was in use. This is on Kodus's side: ${NOTHING_TO_CHANGE}.`,
        cause: "the machine stopped while it was in use (on Kodus's side)",
        fix: 'Nothing to change on your side: run it again, it gets a new machine.',
        side: 'transient',
    },
    template_missing: {
        said: 'The environment has no prepared image to start a machine from.',
        cause: 'the environment has no prepared image to start a machine from',
        fix: "Run the environment's setup again, then run this again.",
        side: 'yours',
    },
    template_failed: {
        // The card and the diagnosis read this prefix as a failed setup (blockers SETUP_FAILED_PREFIX).
        said: "the environment's setup failed: the template this Run waited for ended failed, so no host was started; fix the setup, then run it again",
        cause: "the environment's setup ended failed, so there was no image to start the machine from",
        fix: "Fix the setup (the environment's page shows why), run it again, then run this pull request again.",
        side: 'yours',
    },
    template_unavailable: {
        said: `Kodus could not prepare the machine image of this environment (a problem on Kodus's side): ${NOTHING_TO_CHANGE}. Kodus tries again automatically and the team is alerted.`,
        cause: "Kodus could not prepare the machine image of this environment (on Kodus's side); it is tried again automatically",
        fix: 'Nothing to change on your side. Kodus prepares the image again automatically and the team is alerted: run it again later.',
        side: 'kodus',
    },
    account_too_small: {
        said: 'Kodus cannot start, at the same time, the machines of this size the work needs (a Run needs two: main and the pull request).',
        cause: 'Kodus cannot start, at the same time, the machines of this size the work needs (a Run needs two: main and the pull request)',
        fix: "Choose a smaller machine size in the environment's settings, then run it again.",
        side: 'yours',
    },
};

/** The words for a reason the fleet gave that this table does not know yet: nothing to change, run it again. */
export const UNKNOWN_HOST_FAILURE_WORDS: HostFailureWords = {
    said: `The machine for this could not be started. This is on Kodus's side: ${NOTHING_TO_CHANGE}.`,
    cause: "the machine for this could not be started (on Kodus's side)",
    fix: 'Nothing to change on your side: run it again.',
    side: 'transient',
};

const isHostFailure = (r: string): r is DiagnosisHostFailure => (DIAGNOSIS_HOST_FAILURES as readonly string[]).includes(r);

/** The blocker message for a host failure reason (any string the fleet wrote). */
export function hostFailureMessage(reason: string): string {
    return (isHostFailure(reason) ? HOST_FAILURE_WORDS[reason] : UNKNOWN_HOST_FAILURE_WORDS).said;
}

/**
 * The reason a host failure text says: one of this table's sentences, or the `(reason)` of a message written before
 * it (`the host of pool <p> for this Run could not be started (<reason>); run it again`). Undefined: neither.
 */
export function hostFailureOfText(text: string): DiagnosisHostFailure | undefined {
    for (const r of DIAGNOSIS_HOST_FAILURES) if (text.includes(HOST_FAILURE_WORDS[r].said)) return r;
    return DIAGNOSIS_HOST_FAILURES.find((r) => new RegExp(`\\b${r}\\b`).test(text));
}

/** The words for a host failure text: its reason's, or the unknown reason's. */
export function hostFailureWordsOf(text: string): HostFailureWords & { reason?: DiagnosisHostFailure } {
    const reason = hostFailureOfText(text);
    return reason ? { ...HOST_FAILURE_WORDS[reason], reason } : UNKNOWN_HOST_FAILURE_WORDS;
}
