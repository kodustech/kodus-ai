import { calibrateSeverity } from './finding-fingerprint';

const row = (
    fingerprint: string | undefined,
    severity: 'critical' | 'high' | 'medium' | 'low',
    extra: object = {},
) => ({ fingerprint, severity, ...extra });

describe('calibrateSeverity', () => {
    it('gives every row of a fingerprint the worst severity and keeps the lower as ownSeverity', () => {
        const out = calibrateSeverity([row('fp', 'medium'), row('fp', 'high')]);
        expect(out.map((r) => r.severity)).toEqual(['high', 'high']);
        expect((out[0] as any).ownSeverity).toBe('medium');
        expect((out[1] as any).ownSeverity).toBeUndefined();
    });

    it('does not touch rows of other fingerprints or without one', () => {
        const rows = [row('a', 'low'), row('b', 'high'), row(undefined, 'low')];
        expect(calibrateSeverity(rows)).toEqual(rows);
    });

    it('takes rows stored earlier into account, and keeps an ownSeverity already set', () => {
        const out = calibrateSeverity(
            [row('fp', 'low', { ownSeverity: 'low' })],
            [row('fp', 'critical')],
        );
        expect(out[0].severity).toBe('critical');
        expect((out[0] as any).ownSeverity).toBe('low');
    });
});
