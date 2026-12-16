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
    isIntentAnswer,
} from '@libs/runtime/planner/intent-author';

import type { LlmGateway, LlmResponse } from '../agent/llm-gateway';
import type { RethrowPredicate } from './intent-classifier';

// The intent author's turn (docs/runtime/intent-oracle.md): one
// `runtime.intent_author` call through the product's gateway (the org's BYOK
// and the Run's budget), no tools and no exploration. Its prompt and checks
// are libs/runtime/planner/intent-author.ts; this only makes the call. A PR
// that states nothing spends no turn, an answer that is not JSON (cut at its
// output budget, kr-shop #8) is asked again once, and a failed turn leaves
// the Run with its base comparison only.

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
}

const turnOf = (res: LlmResponse): IntentAuthorTurn => ({
    outputTokens: res.usage.outputTokens,
    chars: res.text.length,
    json: isIntentAnswer(res.text),
    cut: res.usage.outputTokens >= INTENT_AUTHOR_LIMITS.maxOutputTokens,
});

export interface StatedIntentAuthor {
    author(input: IntentAuthorInput, ctx: { runId: string; organizationId: string; runToken: string }): Promise<IntentAuthorResult>;
}

export class IntentAuthor implements StatedIntentAuthor {
    constructor(
        private readonly llm: LlmGateway,
        private readonly opts: { rethrow?: RethrowPredicate } = {},
    ) {}

    async author(input: IntentAuthorInput, ctx: { runId: string; organizationId: string; runToken: string }): Promise<IntentAuthorResult> {
        const version = INTENT_AUTHOR_VERSION;
        if (!hasStatedIntent(input)) return { status: 'no_stated_intent', version };
        try {
            const messages = intentAuthorMessages(input);
            const ask = (m: typeof messages) => this.llm.complete({ ...ctx, task: 'runtime.intent_author', messages: m, maxOutputTokens: INTENT_AUTHOR_LIMITS.maxOutputTokens });
            let res = await ask(messages);
            let usage = res.usage;
            const turns = [turnOf(res)];
            if (!turns[0].json) {
                res = await ask([...messages, { role: 'user', content: INTENT_AUTHOR_RETRY }]);
                usage = { inputTokens: usage.inputTokens + res.usage.inputTokens, outputTokens: usage.outputTokens + res.usage.outputTokens };
                turns.push(turnOf(res));
            }
            const checked = checkIntentProbes(res.text, input);
            return {
                status: 'authored',
                version,
                probes: checked.probes,
                ...(checked.rules ? { rules: checked.rules } : {}),
                ...(checked.browserIntents ? { browserIntents: checked.browserIntents } : {}),
                dropped: checked.dropped,
                usage,
                turns,
            };
        } catch (e) {
            if (this.opts.rethrow?.(e)) throw e;
            return { status: 'unavailable', version, reason: `intent author unavailable: ${(e as Error)?.message ?? 'error'}`.slice(0, 300) };
        }
    }
}
