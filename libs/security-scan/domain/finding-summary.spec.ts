import {
    buildSummaryUserPrompt,
    readSummary,
    SUMMARY_MAX,
    SUMMARY_SCHEMA,
} from './finding-summary';

const finding = {
    title: 'Any user reads any order',
    description: 'The id from the path loads any order.',
    severity: 'high' as const,
    filePath: 'src/orders.ts',
    startLine: 7,
};

describe('readSummary', () => {
    it('keeps each sentence on one line', () => {
        expect(
            readSummary(
                {
                    impact: 'Any customer can\n read other orders.',
                    check: 'Is the route public? ',
                    fix: 'Filter by the caller in findOne.',
                },
                { assumption: 'The route is public.' },
            ),
        ).toEqual({
            impact: 'Any customer can read other orders.',
            check: 'Is the route public?',
            fix: 'Filter by the caller in findOne.',
        });
    });

    it.each([
        ['depends on nothing', {}, 'Is the route public?'],
        [
            'is answered with a statement',
            { assumption: 'x' },
            'The route is public.',
        ],
    ])('has no check when the finding %s', (_why, on, check) => {
        expect(readSummary({ impact: 'A.', check }, on)).toEqual({
            impact: 'A.',
        });
    });

    it('drops a sentence too long to be a summary, and is nothing when all are', () => {
        const long = 'a'.repeat(SUMMARY_MAX + 1);
        expect(readSummary({ impact: long, fix: 'B.' }, {})).toEqual({
            fix: 'B.',
        });
        expect(readSummary({ impact: long }, {})).toBeUndefined();
        expect(readSummary(undefined, {})).toBeUndefined();
    });

    it('never repeats a credential the report quoted', () => {
        const key = 'AKIA' + 'Q3T7WJ5R7ZKLMNBV';
        expect(
            readSummary({ impact: `Anyone can use ${key}.` }, {})?.impact,
        ).not.toContain(key);
    });
});

it('accepts an answer with fields missing', () => {
    expect(SUMMARY_SCHEMA.safeParse({ impact: 'A.' }).success).toBe(true);
});

describe('buildSummaryUserPrompt', () => {
    it('asks for a check only when the finding depends on something', () => {
        expect(buildSummaryUserPrompt({ finding })).toContain(
            'check: leave it out.',
        );
        expect(
            buildSummaryUserPrompt({
                finding: { ...finding, assumption: 'The route is public.' },
            }),
        ).toMatch(/never ask about it\..*"Yes" must mean the problem is real/);
    });
});
