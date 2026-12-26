import { MAX_REFUTED_KEPT, mergeRefuted } from './refuted-findings';

const finding = (line: number, extra = {}) =>
    ({
        title: 'Any user reads any order',
        filePath: 'src/orders.ts',
        startLine: line,
        vulnerabilityClass: 'authz',
        cwe: 'CWE-639',
        ...extra,
    }) as any;

describe('mergeRefuted', () => {
    it('keeps the place, the class and why it was refuted', () => {
        expect(
            mergeRefuted(undefined, [
                { finding: finding(10), rationale: 'admin guard at app.ts:4' },
            ]),
        ).toEqual([
            {
                title: 'Any user reads any order',
                filePath: 'src/orders.ts',
                startLine: 10,
                vulnerabilityClass: 'authz',
                cwe: 'CWE-639',
                rationale: 'admin guard at app.ts:4',
            },
        ]);
    });

    it('does not add a place twice when a slice runs again', () => {
        const kept = mergeRefuted(undefined, [
            { finding: finding(10), rationale: 'a' },
        ]);
        expect(
            mergeRefuted(kept, [{ finding: finding(10), rationale: 'b' }]),
        ).toHaveLength(1);
    });

    it('strips control and direction characters, masks credentials and caps the text', () => {
        const [record] = mergeRefuted(undefined, [
            {
                finding: finding(1, { title: 'x\u202Ey\u0000z' }),
                rationale: `key AKIAABCDEFGHIJKLMNOP ${'w'.repeat(1000)}`,
            },
        ]);
        expect(record.title).toBe('x y z');
        expect(record.rationale).not.toContain('AKIAABCDEFGHIJKLMNOP');
        expect(record.rationale.length).toBeLessThanOrEqual(300);
    });

    it('keeps at most the cap', () => {
        const many = Array.from({ length: MAX_REFUTED_KEPT + 10 }, (_, i) => ({
            finding: finding(i),
            rationale: 'r',
        }));
        expect(mergeRefuted(undefined, many)).toHaveLength(MAX_REFUTED_KEPT);
    });
});
