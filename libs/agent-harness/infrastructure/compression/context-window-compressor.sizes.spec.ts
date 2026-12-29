import type { ModelMessage } from 'ai';

import { messageSizes } from './context-window-compressor';

/**
 * The slow-count log said only `largestRole: "tool"` for a 157 MB message
 * (2026-12-08): nothing named the tool that answered.
 */
describe('messageSizes — which tools the largest message came from', () => {
    const toolMessage = (toolName: string, size: number) =>
        ({
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolCallId: `call-${toolName}`,
                    toolName,
                    output: { type: 'text', value: 'x'.repeat(size) },
                },
            ],
        }) as unknown as ModelMessage;

    it('names the tool of the largest message', () => {
        const sizes = messageSizes(
            [
                { role: 'user', content: 'hi' },
                toolMessage('SMALL_TOOL', 10),
                toolMessage('BIG_TOOL', 5_000),
            ],
            true,
        );
        expect(sizes.largestRole).toBe('tool');
        expect(sizes.largestTools).toEqual(['BIG_TOOL']);
    });

    it('lists each tool of a message once', () => {
        const message = {
            role: 'tool',
            content: [
                ...(toolMessage('A', 100).content as unknown[]),
                ...(toolMessage('B', 100).content as unknown[]),
                ...(toolMessage('A', 100).content as unknown[]),
            ],
        } as unknown as ModelMessage;
        expect(messageSizes([message], false).largestTools).toEqual(['A', 'B']);
    });

    it('names no tool for a plain text message', () => {
        const sizes = messageSizes(
            [{ role: 'user', content: 'a long question'.repeat(10) }],
            false,
        );
        expect(sizes.largestTools).toEqual([]);
        expect(sizes.largestRole).toBe('user');
    });

    it('keeps the sizes it reported before', () => {
        const sizes = messageSizes(
            [
                { role: 'user', content: 'abc' },
                { role: 'user', content: 'de' },
            ],
            true,
        );
        expect(sizes).toEqual({
            messages: 2,
            chars: 5,
            largestChars: 3,
            largestRole: 'user',
            largestTools: [],
            worstCase: true,
        });
    });

    it('never carries a secret, whether in the output or in a tool name', () => {
        const canary = 'sk-live-CANARY-0123456789abcdef';
        const message = {
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolCallId: 'call-1',
                    toolName: 'REAL_TOOL',
                    output: { type: 'text', value: `token=${canary}` },
                },
                // A model picks the name of its own call: a pasted secret
                // or a sentence is no name to log.
                {
                    type: 'tool-call',
                    toolCallId: 'call-2',
                    toolName: `use ${canary} please`,
                    input: { key: canary },
                },
                {
                    type: 'tool-call',
                    toolCallId: 'call-3',
                    toolName: 'x'.repeat(65),
                    input: {},
                },
            ],
        } as unknown as ModelMessage;
        const sizes = messageSizes([message], false);
        expect(sizes.largestTools).toEqual(['REAL_TOOL']);
        expect(JSON.stringify(sizes)).not.toContain(canary);
    });
});
