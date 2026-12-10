/**
 * What the OpenAI Responses API receives for an agent tool that does not set
 * `strict`.
 *
 * Up to @ai-sdk/openai 4.0.76 the field was left out, and the Responses API
 * treats an omitted `strict` as strict schema normalization (optional
 * parameters come back filled, e.g. as empty strings). From 4.0.77
 * (vercel/ai#15889) the SDK sends `strict: false` unless the tool opts in: the
 * non-strict default Chat Completions and the other providers already had. The review
 * agents' tools leave `strict` unset except the finder/verifier done-tool, which
 * sets it explicitly (model-strictness.ts), so this changed the request for
 * every other tool on native OpenAI and Azure. Pinned here so a later SDK bump
 * that moves it again is a visible diff, not a silent one.
 */
import { createOpenAI } from '@ai-sdk/openai';
import { generateText, jsonSchema, tool, type ToolSet } from 'ai';

async function responsesTools(tools: ToolSet): Promise<any[]> {
    let body: any;
    const model = createOpenAI({
        apiKey: 'k',
        fetch: (async (_url: unknown, init?: { body?: unknown }) => {
            body = JSON.parse(String(init?.body));
            return new Response(
                JSON.stringify({
                    id: 'resp',
                    object: 'response',
                    created_at: 0,
                    status: 'completed',
                    model: 'gpt-5.4',
                    output: [
                        {
                            type: 'message',
                            id: 'm',
                            role: 'assistant',
                            status: 'completed',
                            content: [
                                {
                                    type: 'output_text',
                                    text: 'ok',
                                    annotations: [],
                                },
                            ],
                        },
                    ],
                    usage: { input_tokens: 1, output_tokens: 1 },
                }),
                {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                },
            );
        }) as unknown as typeof fetch,
    })('gpt-5.4');
    await generateText({ model, prompt: 'review', tools });
    return body.tools;
}

const READ_FILE_SCHEMA = jsonSchema({
    type: 'object',
    properties: {
        path: { type: 'string' },
        startLine: { type: 'number' },
    },
    required: ['path'],
});

describe('OpenAI Responses function tool strictness on the wire', () => {
    it('a tool that does not set strict goes out as strict: false', async () => {
        const [readFile] = await responsesTools({
            readFile: tool({
                description: 'Read a file',
                inputSchema: READ_FILE_SCHEMA,
            }),
        });

        expect(readFile).toMatchObject({
            type: 'function',
            name: 'readFile',
            strict: false,
        });
    });

    it('a tool that sets strict keeps it', async () => {
        const [submit] = await responsesTools({
            submitResult: tool({
                description: 'Submit',
                inputSchema: READ_FILE_SCHEMA,
                strict: true,
            }),
        });

        expect(submit.strict).toBe(true);
    });
});
