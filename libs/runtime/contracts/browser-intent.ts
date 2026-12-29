import { z } from 'zod';

import { INTENT_ASSERTION_LIMITS, StatedIntentSchema } from '@libs/runtime/contracts/probe-assertions';

// Browser intent checks (docs/runtime/intent-oracle.md "Browser intent
// checks"): a sentence of the author's text that states what a page shows,
// as closed assertions over the text a planned browser probe's expectText
// step read on the PR (`step.N.value`, the innerText of the first element
// the selector matches). Never played on their own: the intent author has no
// way to know the page's markup but the planned probes' selectors, so a check
// is read on the planned browser probes of its page. Nothing the model
// writes is compiled or run.

export const BROWSER_INTENT_LIMITS = {
    selectorChars: 256,
    pageChars: 512,
    maxAssertions: 4,
    maxAnyOf: 12,
    /** The cell clips a step's value at 512 characters (browser-runner/steps.mjs VALUE_MAX): a clipped text is not read line by line. */
    stepValueMax: 512,
} as const;

const selector = z.string().trim().min(1).max(BROWSER_INTENT_LIMITS.selectorChars);
const literal = z.string().min(1).max(INTENT_ASSERTION_LIMITS.literalChars);

/**
 * The closed set:
 * - `textIncludes`: the selector's text contains the literal (a quoted label).
 * - `eachLineIncludes`: every non-empty line of the selector's text (one per
 *   row of a list or table: innerText breaks block elements into lines)
 *   contains one of the literals, case aside. An empty text fails: a list the
 *   sentence describes is not met by no rows.
 */
export const BrowserIntentAssertionSchema = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('textIncludes'), selector, value: literal }),
    z.strictObject({ kind: z.literal('eachLineIncludes'), selector, anyOf: z.array(literal).min(1).max(BROWSER_INTENT_LIMITS.maxAnyOf) }),
]);
export type BrowserIntentAssertion = z.infer<typeof BrowserIntentAssertionSchema>;

/** One sentence about a page, its page path (`/orders`, query aside) and its assertions. */
export const BrowserIntentSchema = z.strictObject({
    id: z.string().min(1).max(64),
    page: z.string().startsWith('/').max(BROWSER_INTENT_LIMITS.pageChars),
    intent: StatedIntentSchema,
    assertions: z.array(BrowserIntentAssertionSchema).min(1).max(BROWSER_INTENT_LIMITS.maxAssertions),
});
export type BrowserIntent = z.infer<typeof BrowserIntentSchema>;

export function browserIntentAssertionText(a: BrowserIntentAssertion): string {
    return a.kind === 'textIncludes' ? `${a.selector} includes ${JSON.stringify(a.value)}` : `each line of ${a.selector} includes one of ${JSON.stringify(a.anyOf)}`;
}

/** The cell cut this text: what it does not hold may come after the cut. The cell counts bytes and never splits a character. */
export const clipped = (text: string) => Buffer.byteLength(text) > BROWSER_INTENT_LIMITS.stepValueMax - 4;

/** One assertion on the text its selector held; inconclusive when there is no text or what it lacks may have been clipped. */
export function evaluateBrowserIntentAssertion(
    a: BrowserIntentAssertion,
    text: string | undefined,
): { outcome: 'held' | 'failed' | 'inconclusive'; expected: string; received: string } {
    const received = text === undefined ? '(no text read)' : text;
    if (a.kind === 'textIncludes') {
        const expected = `contains ${JSON.stringify(a.value)}`;
        if (text === undefined) return { outcome: 'inconclusive', expected, received };
        return { outcome: text.includes(a.value) ? 'held' : clipped(text) ? 'inconclusive' : 'failed', expected, received };
    }
    const expected = `every line contains one of ${JSON.stringify(a.anyOf)}`;
    if (text === undefined || clipped(text)) return { outcome: 'inconclusive', expected, received };
    const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    const words = a.anyOf.map((w) => w.toLowerCase());
    const missing = lines.find((l) => !words.some((w) => l.toLowerCase().includes(w)));
    if (!lines.length) return { outcome: 'failed', expected, received: '(empty)' };
    return missing === undefined ? { outcome: 'held', expected, received } : { outcome: 'failed', expected, received: missing };
}
