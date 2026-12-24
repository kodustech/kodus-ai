/**
 * Keep the forced `json` tool forced on Anthropic-compatible upstreams that
 * think in the budget shape.
 *
 * Anthropic's own API rejects a forced `tool_choice` while `thinking` is
 * `enabled`, so `@ai-sdk/anthropic` >= 4.0.80 quietly turns the JSON response
 * tool's `{ type: 'any' }` into `{ type: 'auto' }` whenever the request carries
 * `thinking: { type: 'enabled' }` (changeset 40a4ce1). That rule is Anthropic's,
 * not the protocol's: DeepSeek's Anthropic endpoint accepts a forced tool WITH
 * thinking (the `deepseek` entry in kernel/reasoning-traits.ts,
 * `forcedToolChoiceRejectsThinking: false`), which is why the structured planner
 * sends it that way ('as-is') and keeps the reasoning on.
 *
 * Under `auto` the model may answer in prose instead of the tool, which turns a
 * structured call into a text parse or a re-ask. This puts the request back to
 * what the SDK sent before the change, only for that one combination: thinking
 * `enabled` + the SDK's JSON response tool + `auto`. Native Anthropic never takes
 * this path (the planner turns thinking off for a forced tool there), and every
 * other request goes out untouched.
 */
type FetchFn = typeof fetch;

/** The JSON response tool `@ai-sdk/anthropic` adds for `Output.object`. */
const SDK_JSON_TOOL_NAME = 'json';
const SDK_JSON_TOOL_DESCRIPTION = 'Respond with a JSON object.';

function isSdkJsonTool(tool: unknown): boolean {
    const t = tool as { name?: unknown; description?: unknown } | null;
    return (
        !!t &&
        t.name === SDK_JSON_TOOL_NAME &&
        t.description === SDK_JSON_TOOL_DESCRIPTION
    );
}

/** The request body with the JSON tool forced again, or undefined when the
 *  body is not the one combination this restores. */
export function restoreForcedJsonToolChoice(body: unknown): unknown {
    const b = body as {
        thinking?: { type?: unknown };
        tool_choice?: { type?: unknown; disable_parallel_tool_use?: unknown };
        tools?: unknown;
    } | null;
    if (
        !b ||
        b.thinking?.type !== 'enabled' ||
        b.tool_choice?.type !== 'auto' ||
        !Array.isArray(b.tools) ||
        !b.tools.some(isSdkJsonTool)
    ) {
        return undefined;
    }
    return {
        ...b,
        tool_choice: {
            ...b.tool_choice,
            type: 'any',
        },
    };
}

export function withForcedJsonToolRestored(baseFetch: FetchFn): FetchFn {
    return async (input, init) => {
        // Agent-loop bodies run to hundreds of KB; only parse the rare body
        // that can be the one combination (a false positive just parses).
        if (
            typeof init?.body !== 'string' ||
            !init.body.includes(SDK_JSON_TOOL_DESCRIPTION) ||
            !init.body.includes('"enabled"')
        ) {
            return baseFetch(input, init);
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(init.body);
        } catch {
            return baseFetch(input, init);
        }
        const restored = restoreForcedJsonToolChoice(parsed);
        if (restored === undefined) return baseFetch(input, init);
        return baseFetch(input, { ...init, body: JSON.stringify(restored) });
    };
}
