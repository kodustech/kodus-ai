import { isCosmeticRule, mentionsFormatting } from './is-cosmetic-rule';

describe('isCosmeticRule', () => {
    it.each([
        [
            'Parameterized queries',
            'Bind SQL parameters instead of building queries with single quotes.',
        ],
        [
            'Reject semicolons in untrusted input',
            'Reject additional SQL statements in a parameter.',
        ],
        [
            'Preserve signed payloads',
            'Do not remove trailing whitespace from signed payloads.',
        ],
        ['Semicolons in HTTP headers', 'Reject malformed headers.'],
        [
            'Validate requests',
            'Reject unexpected fields.\nFor example: blank lines can conceal a second request.',
        ],
        ['Check routes', 'Semicolons?debug=true must be rejected.'],
        ['Check paths', 'Indentation!important is a literal path component.'],
        [
            'Quote SQL parameters',
            'Ruby does not require semicolons inside bound parameters.',
        ],
        ['Validate queries', 'Reject semicolons in untrusted input.'],
        ['Header parsing', 'Avoid semicolons in HTTP headers.'],
        ['Statement stacking', 'Avoid semicolons in SQL.'],
        [
            'Logger',
            'Do not call console.log; it breaks the indentation of the log viewer.',
        ],
    ])('keeps the substantive rule "%s" eligible', (title, rule) => {
        expect(isCosmeticRule({ title, rule })).toBe(false);
    });

    it.each([
        'Semicolons',
        'Avoid unnecessary semicolons at the end of statements.',
        'Always use double-quoted strings for attribute values',
        'Do not leave two consecutive blank lines',
        'Remove trailing whitespace.',
        'Use two spaces for indentation, never tabs',
        'Keep line length under 120 characters',
        'Write one statement per line',
        'Avoid unnecessary semicolons; use the formatter to fix them.',
        'Avoid trailing whitespace!!',
        'No semicolons!!!',
        'Use single quotes?!',
        'Tabs vs. spaces',
        'Ruby does not require semicolons',
        "Ruby doesn't require semicolons to terminate statements.",
        'Do not use semicolons at the end of lines in Ruby.',
        'Prefer double quotes in JSX attribute values',
        'Leave exactly one blank line between methods.',
        'No semicolons in .rb files',
        'Use single quotes in TypeScript code',
        'Avoid semicolons in .rb files',
        'Use single quotes in .ts files',
        'Prefer double quotes in .tsx files',
        'No semicolons in .rb',
        'Use single quotes in .JS files',
    ])('recognizes a formatting directive in either field: %s', (directive) => {
        expect(isCosmeticRule({ title: directive })).toBe(true);
        expect(isCosmeticRule({ rule: directive })).toBe(true);
    });

    it.each([
        'Code must be indented with two spaces, never tabs.',
        'Always use trailing commas in multiline object literals.',
        'Keep lines under 120 characters.',
        'Opening braces go on the same line as the declaration.',
        'Avoid semicolons in queries.',
        'Avoid semicolons in SQL.',
        'Do not call console.log; it breaks the indentation of the log viewer.',
    ])(
        'flags formatting vocabulary the gate leaves to the model: %s',
        (rule) => {
            expect(isCosmeticRule({ title: 'Team style rule', rule })).toBe(
                false,
            );
            expect(mentionsFormatting({ title: 'Team style rule', rule })).toBe(
                true,
            );
        },
    );

    it('does not flag a rule without formatting vocabulary', () => {
        expect(
            mentionsFormatting({
                title: 'Logger',
                rule: 'Use the injected logger instead of console.log.',
            }),
        ).toBe(false);
    });

    // In SQL a single quote is a literal and a double quote an identifier; in
    // shell single quotes stop expansion. The quote kind is the rule.
    it.each([
        'Use single quotes for SQL strings',
        'Use single quotes in SQL strings',
        'Use double quotes in shell strings',
        'Use single quotes in Bash strings',
        'Use single quotes in SQL files',
        'Avoid semicolons in shell files',
        'Use single quotes in .sql files',
        'Avoid semicolons in .sql files',
        'Avoid semicolons in .sql',
        'Use double quotes in .sh files',
        'Use double quotes in .bash files',
        'Avoid semicolons in .h files',
    ])(
        'leaves a quote or semicolon rule outside a language to the model: %s',
        (title) => {
            expect(isCosmeticRule({ title })).toBe(false);
            expect(mentionsFormatting({ title })).toBe(true);
        },
    );

    it('strips a language qualifier in linear time', () => {
        const rule = `Avoid semicolons${' '.repeat(50_000)}x`;
        const started = Date.now();
        expect(isCosmeticRule({ rule })).toBe(false);
        expect(Date.now() - started).toBeLessThan(200);
    });

    it('reads the first sentence of a long rule as it does a short one', () => {
        const rule = `Do not use semicolons in Ruby. ${'Example: x = 1\n'.repeat(200)}`;
        expect(rule.length).toBeGreaterThan(2000);
        expect(isCosmeticRule({ title: 'Ruby style', rule })).toBe(
            isCosmeticRule({ title: 'Ruby style', rule: 'Do not use semicolons in Ruby.' }),
        );
        expect(isCosmeticRule({ title: 'Ruby style', rule })).toBe(true);
    });

    it('leaves a first sentence still running past the scan to the model, in linear time', () => {
        const title = `Use tabs for indentation${';'.repeat(50_000)}x`;
        const started = Date.now();
        expect(isCosmeticRule({ title })).toBe(false);
        expect(Date.now() - started).toBeLessThan(200);
    });
});
