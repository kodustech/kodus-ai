import { projectPrDecision } from './pr-decision-view';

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
