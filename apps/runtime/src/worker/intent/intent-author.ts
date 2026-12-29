import type { BrowserIntent } from '@libs/runtime/contracts/browser-intent';
import type { IntentProbe } from '@libs/runtime/contracts/run-plan';
import {
    checkIntentProbes,
    hasStatedIntent,
    INTENT_AUTHOR_LIMITS,
    INTENT_AUTHOR_RETRY,
    INTENT_AUTHOR_VERSION,
    intentAuthorMessages,
    type IntentAuthorInput,
    intentRepairMessage,
    isIntentAnswer,
    withRepairedProbes,
} from '@libs/runtime/planner/intent-author';

import type { LlmGateway, LlmResponse } from '../agent/llm-gateway';
import type { RethrowPredicate } from './intent-classifier';

// The intent author's turn (docs/runtime/intent-oracle.md): one
// `runtime.intent_author` call through the product's gateway (the org's BYOK
// and the Run's budget), no tools and no exploration. Its prompt and checks
// are libs/runtime/planner/intent-author.ts; this only makes the call. A PR
// that states nothing spends no turn, an answer that is not JSON (cut at its
// output budget, kr-shop #8) is asked again once, probes the checks refused
// for their shape are asked again once with the checks' reasons (the repair:
// those that pass are kept, the rest stay dropped), and a failed turn leaves
// the Run with its base comparison only. Every turn runs inside the caller's
// one step, so a resumed workflow never asks again.

export type IntentAuthorResult =
    | {
          status: 'authored';
          version: string;
          probes: IntentProbe[];
          rules?: IntentProbe[];
          browserIntents?: BrowserIntent[];
          dropped: { reason: string }[];
          usage: LlmResponse['usage'];
          /** Each turn's answer in numbers (never its text): why a Run ended with no intent probe (an answer cut at its budget, or prose). */
          turns?: IntentAuthorTurn[];
          /** The repair turn in numbers, when a probe was refused for its shape. */
          repair?: IntentAuthorRepair;
      }
    | { status: 'no_stated_intent'; version: string }
    | { status: 'unavailable'; version: string; reason: string };

export interface IntentAuthorTurn {
    outputTokens: number;
    /** The answer's length in characters. */
    chars: number;
    /** Whether it was the JSON object asked for. */
    json: boolean;
    /** It spent the whole output budget: the answer was likely cut. */
    cut: boolean;
    /** The repair turn. */
    repair?: true;
}

/**
 * The one repair turn: probes asked again, repaired (now kept), kept as rules
 * and still dropped. `skipped`: no turn was spent because the Run was stopped
 * (`stopped`) or has too little time left (`deadline`), or the turn failed or
 * was aborted and the first answer stands (`failed`).
 */
export interface IntentAuthorRepair {
    asked: number;
    repaired: number;
    /** Repaired, then kept as rule-only intents (a value its source never gives): never played, only lent. */
    rules?: number;
    dropped: number;
    skipped?: 'stopped' | 'deadline' | 'failed';
}

/**
 * Run time the probes keep after the repair turn: with less left than the
 * turn's own timeout plus this, the repair is skipped, so it never pushes
 * the planner's probes into the Run's deadline (`RunDeadlineError`).
 */
export const INTENT_REPAIR_RESERVE_MS = 5 * 60_000;
/** The repair turn's own limit: it asks only the refused probes, a short answer next to the first turn's (the gateway's 300 s). */
export const INTENT_REPAIR_TIMEOUT_MS = 120_000;

/** Settles when the signal aborts: a repair turn whose gateway does not listen still ends on time. */
const abortOf = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

/** When the repair turn may not start: the Run's cancellation and its own deadline (epoch ms). */
export interface IntentAuthorBounds {
    signal?: AbortSignal;
    deadlineAt?: number;
    now?: () => number;
}

const turnOf = (res: LlmResponse): IntentAuthorTurn => ({
    outputTokens: res.usage.outputTokens,
    chars: res.text.length,
    json: isIntentAnswer(res.text),
    cut: res.usage.outputTokens >= INTENT_AUTHOR_LIMITS.maxOutputTokens,
});

export interface StatedIntentAuthor {
    author(input: IntentAuthorInput, ctx: { runId: string; organizationId: string; runToken: string }, bounds?: IntentAuthorBounds): Promise<IntentAuthorResult>;
}

export class IntentAuthor implements StatedIntentAuthor {
    constructor(
        private readonly llm: LlmGateway,
        private readonly opts: { rethrow?: RethrowPredicate } = {},
    ) {}

    async author(input: IntentAuthorInput, ctx: { runId: string; organizationId: string; runToken: string }, bounds: IntentAuthorBounds = {}): Promise<IntentAuthorResult> {
        const version = INTENT_AUTHOR_VERSION;
        if (!hasStatedIntent(input)) return { status: 'no_stated_intent', version };
        try {
            const messages = intentAuthorMessages(input);
            const ask = (m: typeof messages, limit: { signal?: AbortSignal; deadline?: number } = {}) =>
                this.llm.complete({ ...ctx, task: 'runtime.intent_author', messages: m, maxOutputTokens: INTENT_AUTHOR_LIMITS.maxOutputTokens, ...limit });
            let res = await ask(messages);
            let usage = res.usage;
            const turns = [turnOf(res)];
            if (!turns[0].json) {
                res = await ask([...messages, { role: 'user', content: INTENT_AUTHOR_RETRY }]);
                usage = { inputTokens: usage.inputTokens + res.usage.inputTokens, outputTokens: usage.outputTokens + res.usage.outputTokens };
                turns.push(turnOf(res));
            }
            let checked = checkIntentProbes(res.text, input);
            let repair: IntentAuthorRepair | undefined;
            const repairMessage = intentRepairMessage(res.text, checked);
            if (repairMessage) {
                const asked = checked.repairable!.length;
                const now = (bounds.now ?? Date.now)();
                const timeoutMs = INTENT_REPAIR_TIMEOUT_MS;
                const skipped = bounds.signal?.aborted
                    ? ('stopped' as const)
                    : bounds.deadlineAt !== undefined && bounds.deadlineAt - now < timeoutMs + INTENT_REPAIR_RESERVE_MS
                      ? ('deadline' as const)
                      : undefined;
                repair = { asked, repaired: 0, dropped: asked, ...(skipped ? { skipped } : {}) };
                if (!skipped) {
                    try {
                        // Bounded by the Run's stop and its own timeout, whether or not the gateway listens to the signal.
                        const timeout = AbortSignal.timeout(timeoutMs);
                        const signal = bounds.signal ? AbortSignal.any([bounds.signal, timeout]) : timeout;
                        const fixed = await Promise.race([ask([...messages, { role: 'user', content: repairMessage }], { signal, deadline: now + timeoutMs }), abortOf(signal)]);
                        usage = { inputTokens: usage.inputTokens + fixed.usage.inputTokens, outputTokens: usage.outputTokens + fixed.usage.outputTokens };
                        turns.push({ ...turnOf(fixed), repair: true });
                        const merged = withRepairedProbes(res.text, checked, fixed.text, input);
                        const rechecked = checkIntentProbes(merged.text, input);
                        // A probe asked only for a stronger check was already kept: it counts as repaired once nothing is asked of it again.
                        const weak = (c: typeof checked) => (c.repairable ?? []).filter((r) => r.kept).length;
                        const repaired = Math.max(0, rechecked.probes.length - checked.probes.length) + Math.max(0, weak(checked) - weak(rechecked));
                        const asRules = Math.max(0, (rechecked.rules?.length ?? 0) - (checked.rules?.length ?? 0));
                        checked = { ...rechecked, dropped: [...rechecked.dropped, ...merged.refused] };
                        repair = { asked, repaired, ...(asRules ? { rules: asRules } : {}), dropped: Math.max(0, asked - repaired - asRules) };
                    } catch (e) {
                        // A failed repair leaves the first answer's probes as they were; only what the caller marks stops the Run.
                        if (this.opts.rethrow?.(e)) throw e;
                        repair = { asked, repaired: 0, dropped: asked, skipped: 'failed' };
                    }
                }
            }
            return {
                status: 'authored',
                version,
                probes: checked.probes,
                ...(checked.rules ? { rules: checked.rules } : {}),
                ...(checked.browserIntents ? { browserIntents: checked.browserIntents } : {}),
                dropped: checked.dropped,
                usage,
                turns,
                ...(repair ? { repair } : {}),
            };
        } catch (e) {
            if (this.opts.rethrow?.(e)) throw e;
            return { status: 'unavailable', version, reason: `intent author unavailable: ${(e as Error)?.message ?? 'error'}`.slice(0, 300) };
        }
    }
}
