import {
    currentApprovalDecision,
    newestDecidedRun,
    projectPrDecision,
} from './pr-decision-view';

const execution = (dataExecution: Record<string, any> | null) => ({
    uuid: 'exec-1',
    createdAt: '2026-12-01T10:00:00.000Z',
    dataExecution,
});

it('projects the stored decision, per-policy results and risk', () => {
    const view = projectPrDecision(
        execution({
            approvalDecision: {
                kind: 'out-of-scope',
                reason: 'No approval policy matched.',
                requiresHumanApproval: true,
                policies: [
                    {
                        policyId: 'p1',
                        policyName: 'Docs',
                        status: 'not-matched',
                        reason: 'instruction-mismatch',
                        rationale: 'Touches src/payments.',
                        detail: { files: ['src/payments/charge.ts'] },
                    },
                    {
                        policyId: 'p2',
                        policyName: 'Bots',
                        status: 'not-matched',
                        reason: 'author-mismatch',
                    },
                ],
            },
            riskAssessment: {
                status: 'assessed',
                riskIdentified: true,
                reason: 'Changes the charge flow.',
                rules: [{ id: 'r1', name: 'Payments' }],
                snapshot: { headSha: 'abc' },
            },
        }),
    );
    expect(view.executionId).toBe('exec-1');
    expect(view.decision).toMatchObject({ kind: 'out-of-scope' });
    expect(view.policies).toEqual([
        {
            id: 'p1',
            name: 'Docs',
            status: 'not-matched',
            reason: 'instruction-mismatch',
            reasonText: 'The eligibility instruction did not match.',
            rationale: 'Touches src/payments.',
            detail: { files: ['src/payments/charge.ts'] },
        },
        {
            id: 'p2',
            name: 'Bots',
            status: 'not-matched',
            reason: 'author-mismatch',
            reasonText: 'The PR author did not match.',
            rationale: undefined,
            detail: undefined,
        },
    ]);
    expect(view.risk).toEqual({
        status: 'assessed',
        riskIdentified: true,
        reason: 'Changes the charge flow.',
        rules: [{ id: 'r1', name: 'Payments' }],
        reviewedHeadSha: 'abc',
    });
});

it('tolerates executions that predate the stored fields', () => {
    expect(projectPrDecision(execution(null))).toEqual({
        executionId: 'exec-1',
        reviewedAt: '2026-12-01T10:00:00.000Z',
        policies: [],
    });
    const view = projectPrDecision(
        execution({
            approvalDecision: { kind: 'hold', reason: '   ', policies: [null] },
            riskAssessment: { status: 'disabled' },
        }),
    );
    expect(view.decision).toBeUndefined();
    expect(view.policies).toEqual([]);
    expect(view.risk).toEqual({ status: 'disabled' });
});

it('does not read model prose from an unavailable risk result as a rationale', () => {
    const view = projectPrDecision(
        execution({
            riskAssessment: {
                status: 'unavailable',
                reason: 'Kody could not read the diff.',
            },
        }),
    );
    expect(view.risk).toEqual({
        status: 'unavailable',
        reason: 'Kody could not read the diff.',
    });
});

it('drops stored rows that are not valid evidence', () => {
    const view = projectPrDecision(
        execution({
            approvalDecision: {
                kind: 'approved-by-magic',
                reason: 'Anything.',
                policies: [
                    {
                        policyId: 'p1',
                        policyName: 'Docs',
                        status: 'not-matched',
                        reason: 'constructor',
                    },
                    {
                        policyId: 'p2',
                        policyName: 'Docs',
                        status: 'invented',
                        reason: 'matched',
                    },
                    {
                        policyId: 'p3',
                        policyName: 'Ok',
                        status: 'not-matched',
                        reason: 'excluded-file',
                        detail: {
                            files: ['a.lock', 7],
                            changedLines: -1,
                            x: 1,
                        },
                    },
                ],
            },
            riskAssessment: { status: 'sorcery' },
        }),
    );
    expect(view.decision).toBeUndefined();
    expect(view.policies).toEqual([
        {
            id: 'p3',
            name: 'Ok',
            status: 'not-matched',
            reason: 'excluded-file',
            reasonText: 'The PR changes an excluded file.',
            rationale: undefined,
            detail: { files: ['a.lock'] },
        },
    ]);
    expect(view.risk).toBeUndefined();
});

describe('the approval check re-deciding on the same run', () => {
    const reviewed = {
        kind: 'hold',
        reason: 'The review is not clean or did not complete.',
        policies: [
            {
                policyId: 'p1',
                policyName: 'Docs',
                status: 'not-evaluated',
                reason: 'global-veto',
            },
        ],
    };

    it('shows the re-check, not the review hold it replaced', () => {
        const view = projectPrDecision(
            execution({
                approvalDecision: reviewed,
                approvalRecheck: {
                    kind: 'approve',
                    reason: 'Approved.',
                    matchedPolicy: { id: 'p1', name: 'Docs' },
                    policies: [
                        {
                            policyId: 'p1',
                            policyName: 'Docs',
                            status: 'matched',
                            reason: 'matched',
                        },
                    ],
                },
            }),
        );
        expect(view.decision?.kind).toBe('approve');
        expect(view.policies[0].status).toBe('matched');
    });

    it('keeps the review policy results when the re-check held before judging any', () => {
        const view = projectPrDecision(
            execution({
                approvalDecision: reviewed,
                approvalRecheck: {
                    kind: 'hold',
                    reason: 'The PR changed after it was reviewed.',
                },
            }),
        );
        expect(view.decision?.reason).toBe(
            'The PR changed after it was reviewed.',
        );
        expect(view.policies).toHaveLength(1);
    });

    it('reads the same decision for the list and the card', () => {
        const data = {
            approvalDecision: reviewed,
            approvalRecheck: { kind: 'approve', reason: 'Approved.' },
        };
        expect(currentApprovalDecision(data)?.kind).toBe('approve');
        expect(
            currentApprovalDecision({ approvalDecision: reviewed })?.kind,
        ).toBe('hold');
        expect(currentApprovalDecision(null)).toBeUndefined();
    });
});

describe('a run that did not approve because the PR already had an approval', () => {
    const stored = {
        kind: 'hold',
        reason: 'The PR already has an approval, so Kody did not approve again.',
        alreadyApproved: true,
        matchedPolicy: { id: 'p1', name: 'Docs title rule' },
    };

    it('shows the PR as approved on the card and the list alike', () => {
        const data = { approvalDecision: stored };
        expect(currentApprovalDecision(data)?.kind).toBe('approve');
        const view = projectPrDecision(execution(data));
        expect(view.decision).toEqual({
            kind: 'approve',
            reason: stored.reason,
            matchedPolicy: { id: 'p1', name: 'Docs title rule' },
        });
    });

    it('lets a later re-check decide', () => {
        const data = {
            approvalDecision: stored,
            approvalRecheck: { kind: 'hold', reason: 'Held again.' },
        };
        expect(currentApprovalDecision(data)?.kind).toBe('hold');
    });

    it('leaves an ordinary hold a hold', () => {
        const hold = { kind: 'hold', reason: 'Held.' };
        expect(currentApprovalDecision({ approvalDecision: hold })?.kind).toBe(
            'hold',
        );
    });
});

describe('reviewedHeadSha', () => {
    const hold = { kind: 'hold', reason: 'Held.' };

    it('is the commit the decision was made for', () => {
        expect(
            projectPrDecision(
                execution({
                    approvalDecision: { ...hold, reviewedHeadSha: 'aaa111' },
                    riskAssessment: {
                        status: 'assessed',
                        riskIdentified: false,
                        reason: 'Fine.',
                        snapshot: { headSha: 'bbb222' },
                    },
                }),
            ).reviewedHeadSha,
        ).toBe('aaa111');
    });

    it('falls back to the commit the risk assessment read', () => {
        expect(
            projectPrDecision(
                execution({
                    approvalDecision: hold,
                    riskAssessment: {
                        status: 'assessed',
                        riskIdentified: false,
                        reason: 'Fine.',
                        snapshot: { headSha: 'bbb222' },
                    },
                }),
            ).reviewedHeadSha,
        ).toBe('bbb222');
    });

    it('is absent for runs that recorded neither', () => {
        expect(
            projectPrDecision(execution({ approvalDecision: hold }))
                .reviewedHeadSha,
        ).toBeUndefined();
    });
});

describe('newestDecidedRun', () => {
    const run = (status: string, dataExecution: any = {}) => ({
        status,
        dataExecution,
    });
    const decided = { approvalDecision: { kind: 'approve', reason: 'r' } };

    it('takes the newest finished run that recorded a decision or a re-check', () => {
        const recheck = run('skipped', {
            approvalRecheck: { kind: 'hold', reason: 'h' },
        });
        expect(
            newestDecidedRun([
                run('success', {}),
                recheck,
                run('success', decided),
            ]),
        ).toBe(recheck);
    });

    it('passes over runs that decided nothing, whatever their status', () => {
        const older = run('partial_error', decided);
        expect(
            newestDecidedRun([
                run('skipped'),
                run('error'),
                run('success'),
                older,
            ]),
        ).toBe(older);
    });

    it('never takes a run still pending or running', () => {
        const older = run('success', decided);
        expect(
            newestDecidedRun([
                run('in_progress', decided),
                run('pending', decided),
                older,
            ]),
        ).toBe(older);
    });

    it('ignores a stored value that is not an object', () => {
        expect(
            newestDecidedRun([
                run('success', {
                    approvalDecision: null,
                    approvalRecheck: 'x',
                }),
            ]),
        ).toBeUndefined();
    });
});

it('shows why an instruction got no verdict, and still shows rows stored before that existed (#2946)', () => {
    const row = (policyId: string, status: string, reason: string) => ({
        policyId,
        policyName: policyId,
        status,
        reason,
    });
    const view = projectPrDecision(
        execution({
            approvalDecision: {
                kind: 'out-of-scope',
                reason: 'No approval policy matched.',
                policies: [
                    row(
                        'evidence',
                        'not-matched',
                        'instruction-insufficient-context',
                    ),
                    row('diff', 'not-matched', 'instruction-diff-unreadable'),
                    row('failed', 'unavailable', 'instruction-check-failed'),
                    row('legacy', 'unavailable', 'instruction-unavailable'),
                ],
            },
        }),
    );
    expect(view.policies.map(({ id, reasonText }) => [id, reasonText])).toEqual(
        [
            [
                'evidence',
                'The PR does not show enough to confirm the eligibility instruction. Kody checks again when the PR or the policy changes.',
            ],
            [
                'diff',
                'The PR diff is too large or not fully readable, so the eligibility instruction was not checked.',
            ],
            [
                'failed',
                'Kody could not check the eligibility instruction. It will try again.',
            ],
            ['legacy', 'The eligibility instruction could not be evaluated.'],
        ],
    );
});
