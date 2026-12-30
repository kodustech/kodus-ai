import {
    readScanVerdict,
    SCAN_VERDICT_SCHEMA,
    SCAN_VERIFY_TOOL,
} from './scan-verifier';

const state = (over: Record<string, unknown>) =>
    ({
        status: 'completed',
        steps: [],
        artifacts: [],
        trace: [],
        usage: {},
        ...over,
    }) as any;

describe('readScanVerdict', () => {
    it('reads the verdict tool payload', () => {
        const verdict = readScanVerdict(
            state({
                artifacts: [
                    {
                        type: SCAN_VERIFY_TOOL,
                        payload: {
                            keep: false,
                            severity: 'low',
                            assumption: '',
                            rationale: 'RABBITMQ_DEFAULT_USER replaces guest',
                        },
                    },
                ],
            }),
        );
        expect(verdict).toEqual({
            keep: false,
            severity: 'low',
            assumption: undefined,
            rationale: 'RABBITMQ_DEFAULT_USER replaces guest',
            judged: true,
        });
    });

    it('reads a verdict written as JSON in the final answer', () => {
        const verdict = readScanVerdict(
            state({
                steps: [
                    {
                        message: {
                            content:
                                'Checked the callers.\n{"keep": "true", "severity": "MEDIUM", "assumption": "port 9000 is public", "rationale": "reached"}',
                        },
                    },
                ],
            }),
        );
        expect(verdict).toMatchObject({
            keep: true,
            severity: 'medium',
            assumption: 'port 9000 is public',
            judged: true,
        });
    });

    it('ignores a severity outside the scale', () => {
        const verdict = readScanVerdict(
            state({
                artifacts: [
                    {
                        type: SCAN_VERIFY_TOOL,
                        payload: {
                            keep: true,
                            severity: 'urgent',
                            rationale: 'x',
                        },
                    },
                ],
            }),
        );
        expect(verdict.severity).toBeUndefined();
        expect(verdict.keep).toBe(true);
    });

    it('keeps the finding unjudged when the run failed or gave no verdict', () => {
        expect(readScanVerdict(state({ status: 'error' }))).toMatchObject({
            keep: true,
            judged: false,
        });
        expect(
            readScanVerdict(
                state({
                    status: 'max-steps',
                    steps: [{ message: { content: 'still reading' } }],
                }),
            ),
        ).toMatchObject({ keep: true, judged: false });
    });
});

describe('readScanVerdict foothold', () => {
    it('lists foothold in the schema without requiring it', () => {
        expect(Object.keys(SCAN_VERDICT_SCHEMA.properties!)).toContain(
            'foothold',
        );
        expect(SCAN_VERDICT_SCHEMA.required).not.toContain('foothold');
    });

    const verdictOf = (payload: Record<string, unknown>) =>
        readScanVerdict(
            state({ artifacts: [{ type: SCAN_VERIFY_TOOL, payload }] }),
        );

    it('reads the optional foothold, cleaned and capped at 200 characters', () => {
        const verdict = verdictOf({
            keep: true,
            severity: 'high',
            assumption: '',
            foothold: `an authenticated <b>user</b> of the tenant ${'x'.repeat(400)}`,
            rationale: 'reached',
        });
        expect(verdict.foothold).toBeDefined();
        expect(verdict.foothold!.length).toBeLessThanOrEqual(200);
        expect(verdict.foothold).toMatch(/^an authenticated buser/);
        expect(verdict.foothold).not.toMatch(/[<>`]/);
    });

    it('masks a credential it quotes, one the length cap cuts included', () => {
        const key = 'ghp_' + 'a1B2c3D4e5F6'.repeat(3);
        for (const before of ['Holds ', 'x '.repeat(90)]) {
            const { foothold } = verdictOf({
                keep: true,
                severity: 'high',
                foothold: before + key,
                rationale: 'reached',
            });
            expect(foothold).toBeDefined();
            expect(foothold).not.toContain(key.slice(0, 12));
        }
    });

    it('still reads a verdict without one, and an empty one is none', () => {
        expect(
            verdictOf({ keep: true, severity: 'low', rationale: 'x' }).foothold,
        ).toBeUndefined();
        expect(
            verdictOf({
                keep: true,
                severity: 'low',
                foothold: '  ',
                rationale: 'x',
            }).foothold,
        ).toBeUndefined();
    });
});
