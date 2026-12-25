import { cardsOf, outcomeText, proposalText, splitMessage } from './chat-text';
import { plain } from './slack/slack-line';

const discord = { limit: 3000 };
const slack = { limit: 2900, value: plain };

describe('splitMessage', () => {
    it('keeps a short reply whole', () => {
        expect(splitMessage('hello', 200)).toEqual(['hello']);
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
        expect(
            proposalText(
                lines.map((l) => change(l)),
                discord,
            ),
        ).toBe(lines.join('\n'));
    });

    it('names each change when they differ', () => {
        const text = proposalText(
            [change('PR number: 1'), change('Name: x', 'Update a rule')],
            discord,
        );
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
        const shown = proposalText([change(text)], discord);
        expect(shown.startsWith('```\n')).toBe(true);
        expect(shown.endsWith('\n```')).toBe(true);
        expect(shown.match(/```/g)).toHaveLength(2);
    });

    it.each([
        ['Discord', discord, 'x'],
        // Each one takes five characters in Slack.
        ['Slack', slack, '&'],
    ])('says how much it does not show in %s', (_, style, letter) => {
        const shown = proposalText([change(letter.repeat(3100))], style);
        const hidden = /\n(\d+) more characters are not shown/.exec(shown);
        const written = shown.replaceAll('&amp;', '&').split(letter).length - 1;

        expect(shown.length).toBeLessThanOrEqual(style.limit);
        expect(written + Number(hidden?.[1])).toBe(3100);
    });

    it('keeps Slack from reading what a value says', () => {
        const shown = proposalText(
            [change('Ignore: **/*.snap, a/**\nRule: <!channel> & <@U1>')],
            slack,
        );
        expect(shown).not.toMatch(/\*\*|<|>/);
        expect(shown).toContain('&lt;!channel&gt; &amp; &lt;@U1&gt;');
    });

    it('gives each change its own card when one cannot hold them', () => {
        const small = [change('a'), change('b')];
        const large = [change('a'.repeat(2000)), change('b'.repeat(2000))];
        expect(cardsOf(small, discord)).toEqual([small]);
        expect(cardsOf(large, discord)).toEqual([[large[0]], [large[1]]]);
    });
});

describe('outcomeText', () => {
    it('says how each change ended, and never draws its values', () => {
        const ended = [
            { ...change('PR number: 1'), outcome: '✅ Done.' },
            { ...change('Rule: @everyone'), outcome: '❌ Failed.' },
        ];
        expect(outcomeText(ended, 'Ana', discord)).toBe(
            '✅ Done. PR number: 1\n❌ Failed. Start a review\nAnswered by Ana.',
        );
    });
});
