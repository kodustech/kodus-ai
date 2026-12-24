import { proposalDetail, splitMessage } from './discord-text';

describe('splitMessage', () => {
    it('keeps a short reply whole', () => {
        expect(splitMessage('hello')).toEqual(['hello']);
    });

    it('cuts a long reply between lines, losing nothing', () => {
        const lines = Array.from({ length: 80 }, (_, i) => `line ${i} of it`);
        const parts = splitMessage(lines.join('\n'), 200);

        expect(parts.every((p) => p.length <= 200)).toBe(true);
        expect(parts.join('\n').split('\n')).toEqual(lines);
    });

    it('closes and reopens a code block it has to cut', () => {
        const code = Array.from({ length: 40 }, (_, i) => `const a${i} = 1;`);
        const parts = splitMessage(
            ['```ts', ...code, '```', 'done'].join('\n'),
            200,
        );

        for (const part of parts) {
            expect(part.length).toBeLessThanOrEqual(200);
            expect(part.match(/^```/gm)!.length % 2).toBe(0);
        }
        for (const line of code) {
            expect(parts.filter((p) => p.includes(line))).toHaveLength(1);
        }
    });

    it('cuts a line with no spaces', () => {
        const parts = splitMessage('x'.repeat(450), 200);
        expect(parts.join('')).toBe('x'.repeat(450));
    });
});

describe('proposalDetail', () => {
    it('cannot be closed early by what the call carries, and says what it hides', () => {
        const shown = proposalDetail(
            `${'x'.repeat(2990)}\`\`\`${'y'.repeat(107)}`,
        );
        expect(shown.match(/```/g)).toHaveLength(2);
        expect(shown).toContain('100 more characters are not shown');
    });
});
