import {
    cardsOf,
    outcomeText,
    proposalText,
    splitMessage,
} from './discord-text';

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

const change = (text: string, title = 'Start a review') => ({
    actionId: 'a',
    title,
    text,
});

describe('proposalText', () => {
    it('lists changes of one kind in plain lines', () => {
        const lines = [1, 2].map(
            (n) => `Repository: a/my_api · PR number: ${n}`,
        );
        expect(proposalText(lines.map((l) => change(l)))).toBe(
            lines.join('\n'),
        );
    });

    it('names each change when they differ', () => {
        const text = proposalText([
            change('PR number: 1'),
            change('Name: x', 'Update a rule'),
        ]);
        expect(text).toBe(
            '**Start a review**\nPR number: 1\n**Update a rule**\nName: x',
        );
    });

    it.each([
        'Rule: [safe](https://evil.test)',
        'Rule: @everyone',
        'Rule: ||hidden||',
        'Rule: ```out',
        'Rule: _soft_',
    ])('shows as written what Discord would draw otherwise: %s', (text) => {
        const shown = proposalText([change(text)]);
        expect(shown.startsWith('```\n')).toBe(true);
        expect(shown.endsWith('\n```')).toBe(true);
        expect(shown.match(/```/g)).toHaveLength(2);
    });

    it('says how much it does not show', () => {
        expect(proposalText([change('x'.repeat(3100))])).toContain(
            '100 more characters are not shown here.',
        );
    });

    it('gives each change its own card when one cannot hold them', () => {
        const small = [change('a'), change('b')];
        const large = [change('a'.repeat(2000)), change('b'.repeat(2000))];
        expect(cardsOf(small)).toEqual([small]);
        expect(cardsOf(large)).toEqual([[large[0]], [large[1]]]);
    });
});

describe('outcomeText', () => {
    it('says how each change ended, and never draws its values', () => {
        const ended = [
            { ...change('PR number: 1'), outcome: '✅ Done.' },
            { ...change('Rule: @everyone'), outcome: '❌ Failed.' },
        ];
        expect(outcomeText(ended, 'Ana')).toBe(
            '✅ Done. PR number: 1\n❌ Failed. Start a review\nAnswered by Ana.',
        );
    });
});
