import { fitComment, fixedPart, REPORT_COMMENT_MAX_CHARS, type CommentPart } from './fit-comment';

const NOTE = ['', '_shortened_'];
const rows = (n: number, size: number, short?: number): CommentPart['items'] =>
    Array.from({ length: n }, (_, i) => ({ full: [`${i}:`.padEnd(size, 'x')], ...(short ? { short: [`${i}:`.padEnd(short, 's')] } : {}) }));

describe('fitComment', () => {
    it('joins the parts untouched when they fit', () => {
        const parts: CommentPart[] = [fixedPart(['# title']), { head: ['list'], items: rows(3, 10), tail: ['end'] }, fixedPart(['footer'])];
        expect(fitComment(parts, 1000, NOTE)).toBe(['# title', 'list', '0:xxxxxxxx', '1:xxxxxxxx', '2:xxxxxxxx', 'end', 'footer'].join('\n'));
    });

    it('cuts the largest part from its end, says how many were left out, and puts the note before the last part', () => {
        const parts: CommentPart[] = [
            fixedPart(['# title']),
            { head: ['small'], items: rows(2, 10) },
            { head: ['large'], items: rows(20, 50), tail: ['large ends'], more: (left) => [`${left} more`] },
            fixedPart(['footer']),
        ];
        const out = fitComment(parts, 400, NOTE);
        expect(out.length).toBeLessThanOrEqual(400);
        const lines = out.split('\n');
        // The small part is whole; the large one keeps its first rows, its count and its end.
        expect(lines).toEqual(expect.arrayContaining(['small', '0:xxxxxxxx', '1:xxxxxxxx', 'large', 'large ends']));
        const kept = lines.filter((l) => l.length === 50).length;
        expect(kept).toBeGreaterThan(0);
        expect(lines).toContain(`${20 - kept} more`);
        expect(lines.indexOf(`${20 - kept} more`)).toBe(lines.indexOf('large ends') - 1);
        expect(lines.slice(-3)).toEqual(['', '_shortened_', 'footer']);
    });

    it('gives an item its short form, from the last one back, before any item leaves', () => {
        const parts: CommentPart[] = [{ head: ['list'], items: rows(4, 100, 10), more: (left) => [`${left} more`] }, fixedPart(['footer'])];
        const lines = fitComment(parts, 300, NOTE).split('\n');
        expect(lines.filter((l) => /^\d:/.test(l)).map((l) => l.length)).toEqual([100, 100, 10, 10]);
        expect(lines.some((l) => l.endsWith('more'))).toBe(false);
    });

    it('never drops an item of a part that keeps its items: they take their short form after every other part gave what it could', () => {
        const parts: CommentPart[] = [
            fixedPart(['# verdict'], true),
            { head: ['findings'], items: rows(5, 200, 12), keepItems: true, essential: true },
            { head: ['table'], items: rows(30, 80), more: (left) => [`${left} more`] },
            fixedPart(['footer'], true),
        ];
        const roomy = fitComment(parts, 1200, NOTE).split('\n');
        // The table gave way first: the findings are still whole.
        expect(roomy.filter((l) => l.length === 200)).toHaveLength(5);
        expect(roomy.some((l) => /^\d+ more$/.test(l))).toBe(true);
        const tight = fitComment(parts, 500, NOTE);
        expect(tight.length).toBeLessThanOrEqual(500);
        const lines = tight.split('\n');
        for (let i = 0; i < 5; i++) expect(lines.some((l) => l.startsWith(`${i}:`))).toBe(true);
        expect(lines[0]).toBe('# verdict');
        expect(lines.at(-1)).toBe('footer');
    });

    it('never answers more than the bound', () => {
        const parts: CommentPart[] = [fixedPart(['x'.repeat(5000)], true), fixedPart(['footer'], true)];
        expect(fitComment(parts, 1000, NOTE).length).toBeLessThanOrEqual(1000);
    });

    it('bounds a report comment below the smallest body a supported forge accepts', () => {
        expect(REPORT_COMMENT_MAX_CHARS).toBeLessThan(32_768 - 256);
    });
});
