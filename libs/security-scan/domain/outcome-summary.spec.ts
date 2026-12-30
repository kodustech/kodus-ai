import {
    deferredText,
    fixedText,
    hasOutcome,
    notCheckedText,
    outcomeHeadline,
    outcomeSummary,
    type OutcomeFinding,
    type OutcomeScan,
} from './outcome-summary';

const latest: OutcomeScan = {
    uuid: 'scan-2',
    createdAt: '2026-12-10T10:00:00.000Z',
    status: 'completed',
    commitSha: 'bbbbbbbbbb',
    analyses: ['code'],
    coverage: {
        examinedByClass: [
            { vulnerabilityClass: 'authz', filePaths: ['src/read.ts'] },
        ],
    },
};

const proven = { verified: true };
const finding = (over: Partial<OutcomeFinding>): OutcomeFinding => ({
    uuid: 'i1',
    title: 'Any user can read other invoices',
    status: 'open',
    filePath: 'src/read.ts',
    vulnerabilityClass: 'authz',
    createdAt: '2026-12-01T10:00:00.000Z',
    lastSeenCommitSha: 'aaaaaaaaaa',
    evidence: proven,
    ...over,
});

describe('outcomeSummary', () => {
    it('does not count as fixed a finding gone at another commit with no proof its file changed', () => {
        // The branch moved; nothing stored says this file did.
        const s = outcomeSummary({
            latest,
            findings: [
                finding({ status: 'resolved', lastMissedScanId: 'scan-2' }),
            ],
        })!;
        expect(s.fixed).toEqual([]);
        expect(s.notChecked).toEqual([
            expect.objectContaining({ issueId: 'i1', why: 'change-unknown' }),
        ]);
        expect(notCheckedText(s.notChecked[0])).toContain(
            'cannot tell whether this code changed',
        );
    });

    it('never counts as fixed a finding in a file the latest scan did not read', () => {
        // Cut by the limit: still open, its file absent from what was read.
        const s = outcomeSummary({
            latest,
            findings: [
                finding({ uuid: 'cut', filePath: 'src/billing/cut.ts' }),
            ],
        })!;
        expect(s.fixed).toEqual([]);
        expect(s.notChecked).toEqual([
            expect.objectContaining({ issueId: 'cut', why: 'not-read' }),
        ]);
        expect(notCheckedText(s.notChecked[0])).toContain('Not checked again');
    });

    it('never counts as fixed a finding gone at the same commit', () => {
        const s = outcomeSummary({
            latest,
            findings: [
                finding({
                    status: 'resolved',
                    lastMissedScanId: 'scan-2',
                    lastSeenCommitSha: 'bbbbbbbbbb',
                }),
            ],
        })!;
        expect(s.fixed).toEqual([]);
        expect(s.notChecked[0].why).toBe('same-code');
    });

    it('does not guess a change when a commit is missing', () => {
        const s = outcomeSummary({
            latest,
            findings: [
                finding({
                    status: 'resolved',
                    lastMissedScanId: 'scan-2',
                    lastSeenCommitSha: undefined,
                }),
            ],
        })!;
        expect(s.fixed).toEqual([]);
        expect(s.notChecked[0].why).toBe('change-unknown');
    });

    it('counts a merged pull request whose fix check confirmed it, with the link', () => {
        const s = outcomeSummary({
            latest,
            findings: [
                finding({
                    status: 'resolved',
                    resolvedAt: '2026-12-11T00:00:00.000Z',
                    verifiedFixes: [
                        { number: 42, url: 'https://git.example/pr/42' },
                    ],
                }),
            ],
        })!;
        expect(s.fixed[0]).toMatchObject({
            how: 'fix-pr',
            pr: { number: 42, url: 'https://git.example/pr/42' },
        });
        expect(fixedText(s.fixed[0])).toContain('Pull request #42');
    });

    it('leaves out what an earlier scan resolved, and a finding missed once in a file read', () => {
        const s = outcomeSummary({
            latest,
            findings: [
                finding({ status: 'resolved', lastMissedScanId: 'scan-1' }),
                finding({ uuid: 'missed-once' }),
            ],
        })!;
        expect(hasOutcome(s)).toBe(false);
    });

    it('says nothing about reads on a scan stored before per-class coverage', () => {
        const s = outcomeSummary({
            latest: { ...latest, coverage: {} },
            findings: [finding({ filePath: 'src/other.ts' })],
        })!;
        expect(s.notChecked).toEqual([]);
    });

    it('lists dismissed findings and accepted checks with who, why and the review date', () => {
        const s = outcomeSummary({
            latest,
            now: new Date('2026-12-20T00:00:00.000Z'),
            findings: [
                finding({
                    status: 'dismissed',
                    dismissal: {
                        category: 'accepted-risk',
                        reason: 'Internal tool only',
                        by: { email: 'dev@example.com' },
                        at: '2026-12-05T00:00:00.000Z',
                        until: '2027-03-31T23:59:59.000Z',
                    },
                }),
            ],
            accepted: [
                {
                    key: 'agent:workflow-unpinned-action:.github/workflows/ci.yml',
                    reason: 'Pinned by the org policy',
                    by: 'ops@example.com',
                    at: '2026-11-01T00:00:00.000Z',
                    until: '2026-12-01T23:59:59.000Z',
                    expired: true,
                },
            ],
        })!;
        expect(s.deferred).toHaveLength(2);
        expect(deferredText(s.deferred[0])).toBe(
            'Any user can read other invoices. Risk accepted. Decided by dev@example.com on 2026-12-05. Look at it again by 2027-03-31.',
        );
        expect(s.deferred[0].reason).toBe('Internal tool only');
        expect(deferredText(s.deferred[1])).toContain(
            'has passed: decide again',
        );
    });

    it('shows an unproven finding by class and place only', () => {
        const s = outcomeSummary({
            latest,
            findings: [
                finding({
                    status: 'resolved',
                    lastMissedScanId: 'scan-2',
                    evidence: { verified: false },
                    startLine: 7,
                }),
            ],
        })!;
        expect(s.notChecked[0].title).toBe(
            'Unconfirmed finding at src/read.ts:7: can someone read or change data, or run actions, they should not (authorization)?',
        );
        // An unproven finding is told only as its question, never as what may happen.
        expect(s.notChecked[0].title).not.toMatch(/may/);
    });

    it('names only the groups that hold something, never a zero', () => {
        const s = outcomeSummary({
            latest,
            findings: [
                finding({
                    status: 'resolved',
                    lastMissedScanId: 'scan-2',
                    verifiedFixes: [
                        { number: 1, url: 'https://git.example/pr/1' },
                    ],
                }),
            ],
        })!;
        expect(outcomeHeadline(s)).toBe(
            'After the scan of 2026-12-10: 1 fixed.',
        );
    });

    it('gives nothing for a scan that did not read code or did not end', () => {
        expect(
            outcomeSummary({
                latest: { ...latest, analyses: ['supply'] },
                findings: [],
            }),
        ).toBeUndefined();
        expect(
            outcomeSummary({
                latest: { ...latest, status: 'failed' },
                findings: [],
            }),
        ).toBeUndefined();
    });
});
