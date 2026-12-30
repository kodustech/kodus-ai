import {
    emptyTrace,
    firstCallTouching,
    MAX_TRACED_FINDINGS,
    mergeTrace,
    recordLensSteps,
    recordReportedStep,
} from './lens-trace';

describe('lens trace', () => {
    it('counts lens runs by the step they ended at, per class', () => {
        const trace = emptyTrace(30);
        recordLensSteps(trace, 'authz', 7);
        recordLensSteps(trace, 'authz', 7);
        recordLensSteps(trace, 'ssrf', 30);
        expect(trace.stepsByClass.authz![7]).toBe(2);
        expect(trace.stepsByClass.ssrf![30]).toBe(1);
        expect(trace.stepsByClass.injection).toBeUndefined();
    });

    it('puts a run past the limit in the last slot, never out of range', () => {
        const trace = emptyTrace(30);
        recordLensSteps(trace, 'authz', 99);
        recordLensSteps(trace, 'authz', -3);
        recordLensSteps(trace, 'authz', Number.NaN);
        expect(trace.stepsByClass.authz).toHaveLength(32);
        expect(trace.stepsByClass.authz![31]).toBe(1);
        expect(trace.stepsByClass.authz![0]).toBe(2);
    });

    it('keeps the step of each reported finding, with whether it was verified', () => {
        const trace = emptyTrace(30);
        recordReportedStep(trace, {
            vulnerabilityClass: 'resource_exhaustion',
            step: 8,
            touchedAtCall: 2,
            verified: true,
        });
        recordReportedStep(trace, {
            vulnerabilityClass: 'authz',
            step: 21,
            verified: false,
        });
        expect(trace.reported).toEqual([
            {
                vulnerabilityClass: 'resource_exhaustion',
                step: 8,
                touchedAtCall: 2,
                verified: true,
            },
            { vulnerabilityClass: 'authz', step: 21, verified: false },
        ]);
    });

    it('bounds the findings it keeps', () => {
        const trace = emptyTrace(30);
        for (let i = 0; i < MAX_TRACED_FINDINGS + 5; i++) {
            recordReportedStep(trace, {
                vulnerabilityClass: 'authz',
                step: 1,
                verified: true,
            });
        }
        expect(trace.reported).toHaveLength(MAX_TRACED_FINDINGS);
    });

    it('finds the first call that names the file', () => {
        const calls = [
            { args: { pattern: 'ReadAll' } },
            { args: { path: 'apps/x/observer.go', start: 1 } },
            { args: { path: 'apps/x/observer.go' } },
        ];
        expect(firstCallTouching(calls, 'apps/x/observer.go')).toBe(2);
        expect(firstCallTouching(calls, 'other.go')).toBeUndefined();
        expect(firstCallTouching(undefined, 'a')).toBeUndefined();
    });

    it('adds the slices of a scan together', () => {
        const a = emptyTrace(30);
        recordLensSteps(a, 'authz', 5);
        recordReportedStep(a, {
            vulnerabilityClass: 'authz',
            step: 5,
            verified: true,
        });
        const b = emptyTrace(30);
        recordLensSteps(b, 'authz', 5);
        recordLensSteps(b, 'ssrf', 9);
        const merged = mergeTrace(a, b)!;
        expect(merged.stepsByClass.authz![5]).toBe(2);
        expect(merged.stepsByClass.ssrf![9]).toBe(1);
        expect(merged.reported).toHaveLength(1);
        expect(mergeTrace(undefined, b)).toBe(b);
        expect(mergeTrace(a, undefined)).toBe(a);
    });
});
