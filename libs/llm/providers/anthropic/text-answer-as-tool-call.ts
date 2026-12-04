/**
 * Anthropic-compatible text-answer repair for FORCED structured calls.
 *
 * `LLM.run` with a `schema` asks the AI SDK for an object, and on the Anthropic
 * transport the SDK does it as a forced tool call: it sends ONE tool named
 * `json` with `tool_choice: { type: 'any' }` and reads the answer out of the
 * `tool_use` block. That contract holds on native Anthropic, which enforces
 * `tool_choice`. Some compatible upstreams (measured on StepFun `step-5`, issue
 * #2867) IGNORE `tool_choice`: the model answers with the exact JSON object as a
 * plain `text` block and `stop_reason: 'end_turn'`. The SDK then finds no tool
 * call and throws `NoObjectGeneratedError` ("could not parse the response"), so
 * prose recovery, enrichment and dedup lose an answer that was, in fact, the
 * object they asked for.
 *
 * This wraps the transport `fetch` of the anthropic module's COMPATIBLE branch
 * (the generic endpoint and the brands built on it): when the REQUEST forced a
 * tool and the response carries no `tool_use` but does carry text that parses
 * as one JSON object, that text is rewritten into the `tool_use` block the SDK
 * was looking for. Everything else is left alone — a response that already has a
 * `tool_use` (the provider honoured `tool_choice`), a request that forces no
 * tool (plain text and streaming calls), a non-JSON body (SSE), a stderr-style
 * error body, and a text answer that is not one JSON object all pass through
 * byte-for-byte, so the failure mode is unchanged for them.
 *
 * KNOWN LIMITATIONS (deliberate):
 *  - The rewrite is strict about the text: one parseable JSON OBJECT, no
 *    Markdown fence around it. A fenced answer stays a failure here because the
 *    repair toolkit downstream (`extractJsonFromText`) already owns fence
 *    handling, and inventing a second reader here would make two places decide
 *    what the model said.
 *  - Streamed (SSE) responses are passed through: the review pipeline runs
 *    `generateText` (non-streaming), so the JSON path is the one it hits.
 *  - The request body must be readable as a string (the AI SDK's own JSON
 *    POST). A streamed request body is left alone rather than consumed.
 */
import { createHash } from 'node:crypto';

type FetchFn = typeof fetch;

interface ToolChoice {
    type?: unknown;
    name?: unknown;
}

interface RequestBody {
    tool_choice?: ToolChoice;
    tools?: Array<{ name?: unknown }>;
}

interface ContentBlock {
    type?: unknown;
    text?: unknown;
}

interface MessageBody {
    content?: unknown;
    stop_reason?: unknown;
}

/**
 * The tool a request FORCES, or null when it forces none.
 *
 * Only the two force shapes count: `{ type: 'tool', name }` and `{ type: 'any' }`
 * (any-tool). `auto`/`none` are not forced, so a provider answering them with
 * text is doing what it was asked, and the SDK's text path is the right reader.
 * An `any` call names no tool, so it resolves to the single declared tool — the
 * SDK declares exactly one (`json`) for a structured call; more than one is not
 * a shape this repair can attribute an answer to.
 */
export function forcedToolName(rawBody: unknown): string | null {
    if (typeof rawBody !== 'string' || rawBody.length === 0) return null;
    let body: RequestBody;
    try {
        body = JSON.parse(rawBody) as RequestBody;
    } catch {
        return null;
    }
    const choice = body?.tool_choice;
    if (!choice || typeof choice !== 'object') return null;
    if (choice.type === 'tool') {
        return typeof choice.name === 'string' && choice.name.length > 0
            ? choice.name
            : null;
    }
    if (choice.type === 'any') {
        const tools = Array.isArray(body.tools) ? body.tools : [];
        const names = tools
            .map((tool) => tool?.name)
            .filter((name): name is string => typeof name === 'string');
        return names.length === 1 ? names[0] : null;
    }
    return null;
}

/** A stable id for the synthetic tool call, derived from the answer itself. */
const toolCallId = (answer: string): string =>
    `toolu_kodus_${createHash('sha1').update(answer).digest('hex').slice(0, 16)}`;

/**
 * Rewrite a text-only JSON answer into the `tool_use` block the SDK reads.
 * Returns the payload unchanged (same reference) when it does not apply, so the
 * caller can skip re-serializing.
 */
export function answerAsToolUse(
    payload: MessageBody,
    toolName: string,
): MessageBody {
    if (!Array.isArray(payload?.content)) return payload;
    const blocks = payload.content as ContentBlock[];
    if (blocks.some((block) => block?.type === 'tool_use')) return payload;

    // The SDK concatenates every text part before parsing, so the answer is the
    // join of them — not the first block that happens to look like JSON.
    const answer = blocks
        .filter(
            (block) => block?.type === 'text' && typeof block.text === 'string',
        )
        .map((block) => block.text as string)
        .join('');
    if (answer.trim().length === 0) return payload;

    let parsed: unknown;
    try {
        parsed = JSON.parse(answer);
    } catch {
        return payload;
    }
    if (
        parsed === null ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed)
    ) {
        return payload;
    }

    // Everything that is not the textual answer is kept as the provider sent
    // it: a `thinking` block (already signed by the repair that runs before
    // this one) stays in place, only the text it replaces is dropped.
    const kept = blocks.filter((block) => block?.type !== 'text');

    return {
        ...payload,
        content: [
            ...kept,
            {
                type: 'tool_use',
                id: toolCallId(answer),
                name: toolName,
                input: parsed,
            },
        ],
        // What the provider would have said had it honoured `tool_choice`.
        stop_reason: 'tool_use',
    };
}

export function withTextAnswerAsToolCall(baseFetch: FetchFn): FetchFn {
    return async (input, init) => {
        const res = await baseFetch(input, init);
        if (!res.ok) return res;
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) return res;

        const toolName = forcedToolName(init?.body);
        if (!toolName) return res;

        const text = await res.text();
        let body = text;
        try {
            const payload = JSON.parse(text) as MessageBody;
            const repaired = answerAsToolUse(payload, toolName);
            if (repaired !== payload) body = JSON.stringify(repaired);
        } catch {
            // Not JSON we can read — return the body verbatim.
        }
        return new Response(body, {
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
        });
    };
}
