import { groupByOwner, ownerLine, type OwnedFinding } from './owner-notice';

const provenAt = {
    commitSha: 'aaa',
    files: [{ path: 'src/a.ts', blob: 'b1' }],
};
const moved = { commitSha: 'bbb', files: [{ path: 'src/a.ts', blob: 'b2' }] };
const finding = (over: Partial<OwnedFinding> = {}): OwnedFinding => ({
    uuid: 'f1',
    filePath: 'src/a.ts',
    startLine: 3,
    vulnerabilityClass: 'injection',
    owner: { username: 'alice', email: 'alice@example.com' },
    evidence: { verified: true },
    ...over,
});

describe('owner notice for a proof made on code that has changed since', () => {
    const recheck = finding({
        uuid: 'f2',
        evidence: { verified: true, provenAt, seenAt: moved },
    });

    it('never says proven alone, and asks to check before fixing', () => {
        expect(ownerLine(recheck)).toBe(
            'At src/a.ts:3, input may run as code or as part of a query. How sure: it was proven, but on an older version of this code, and the code has changed since. Next step: check that the problem is still there, then fix it.',
        );
    });

    it('counts it apart from proven and open questions, after the proven ones', () => {
        const { groups } = groupByOwner([recheck, finding()]);
        expect(groups[0].tiers).toEqual({
            proven: 1,
            assumes: 0,
            questions: 0,
            recheck: 1,
        });
        expect(groups[0].findings.map((f) => f.uuid)).toEqual(['f1', 'f2']);
    });
});
