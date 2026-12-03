import { balanceSpecs } from './balance';
import { planReruns } from './classifier';
import { failFast, isEnvironmentFailure, orderBin, orderBins } from './order';
import type { SpecResult } from './types';

const stats = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { p50Ms: v }]));

describe('orderBin (risk first)', () => {
    const durations = { a: 100, b: 500, c: 300, d: 200, e: 400 };
    it('runs the specs that failed before first, then those covering the diff (more changed files first), then the rest by duration', () => {
        const order = orderBin(['a', 'b', 'c', 'd', 'e'], { failedBefore: ['a'], diffCoverage: { c: 1, d: 3 }, durations });
        expect(order).toEqual(['a', 'd', 'c', 'b', 'e']);
    });
    it('orders the rest longest first, ties by path', () => {
        expect(orderBin(['a', 'd', 'c'], { failedBefore: [], diffCoverage: {}, durations: { a: 100, c: 100, d: 100 } })).toEqual(['a', 'c', 'd']);
        expect(orderBin(['a', 'b', 'c'], { failedBefore: [], diffCoverage: {}, durations })).toEqual(['b', 'c', 'a']);
    });
    it('a spec that failed before and covers the diff stays among the failed-before ones, by coverage', () => {
        expect(orderBin(['a', 'b', 'c'], { failedBefore: ['a', 'b'], diffCoverage: { b: 2 }, durations })).toEqual(['b', 'a', 'c']);
    });
    it('keeps every spec exactly once and invents none', () => {
        const order = orderBin(['a', 'b', 'c'], { failedBefore: ['zzz'], diffCoverage: { yyy: 4 }, durations });
        expect([...order].sort()).toEqual(['a', 'b', 'c']);
    });
    it('without any duration it keeps the order it was given for the rest', () => {
        expect(orderBin(['x', 'y', 'z'], { failedBefore: [], diffCoverage: {}, durations: {} })).toEqual(['x', 'y', 'z']);
    });
});

describe('orderBins', () => {
    it('reorders inside each bin and leaves which bin a spec is in as the balance decided', () => {
        const files = ['a', 'b', 'c', 'd', 'e'].map((path) => ({ path, sizeBytes: 1 }));
        const s = stats({ a: 600, b: 500, c: 400, d: 300, e: 200 });
        const plan = balanceSpecs(files, s, 3);
        const ordered = orderBins(plan, { failedBefore: ['e'], diffCoverage: {}, durations: { a: 600, b: 500, c: 400, d: 300, e: 200 } });
        expect(ordered.map((b) => [...b].sort())).toEqual(plan.bins.map((b) => [...b.specs].sort()));
        expect(ordered[1]).toEqual(['e', 'b']);
    });
});

/** A main baseline was found and no spec fails on it: the ratio stop reads every red spec. */
const ratio = { failingOnMain: new Set<string>() };

describe('failFast', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
    const results = (failed: boolean[]) => failed.map((f, i) => ({ spec: `s${i}`, failed: f }));

    it('stops the first pass when 3 of the first 10 specs failed, and marks the rest not_run', () => {
        const r = failFast({ ratio, allSpecs: ids(100), finished: results([true, false, true, false, false, true, false, false, false, false]) });
        expect(r.stop).toBe(true);
        expect(r.notRun).toHaveLength(90);
        expect(r.notRun[0]).toBe('s10');
    });
    it('does not stop at 2 of the first 10', () => {
        const r = failFast({ ratio, allSpecs: ids(100), finished: results([true, false, true, false, false, false, false, false, false, false]) });
        expect(r).toEqual({ stop: false, notRun: [] });
    });
    it('stops as soon as the failures already exceed a quarter of the first batch', () => {
        const r = failFast({ ratio, allSpecs: ids(100), finished: results([true, true, true]) });
        expect(r.stop).toBe(true);
        expect(r.notRun).toHaveLength(97);
    });
    it('does not stop early on fewer failures than that', () => {
        expect(failFast({ ratio, allSpecs: ids(100), finished: results([true, true]) }).stop).toBe(false);
    });
    it('the first batch is at least 5 specs: a 20-spec suite looks at 5', () => {
        expect(failFast({ ratio, allSpecs: ids(20), finished: results([true, true]) }).stop).toBe(true); // 2 of 5 is 40%
        expect(failFast({ ratio, allSpecs: ids(20), finished: results([true, false, false, false, false]) }).stop).toBe(false); // 1 of 5 is 20%
    });
    it('only the first batch counts: failures later do not stop it', () => {
        const finished = results([...Array(10).fill(false), true, true, true, true, true]);
        expect(failFast({ ratio, allSpecs: ids(100), finished }).stop).toBe(false);
    });
    it('a suite smaller than the batch looks at all of it', () => {
        expect(failFast({ ratio, allSpecs: ids(3), finished: results([true, true, false]) }).stop).toBe(true);
    });
    it('without a main baseline (no ratio input) the ratio stop does not fire, however many of the first batch failed', () => {
        expect(failFast({ allSpecs: ids(100), finished: results([true, true, true, true, true, true, true, true, true, true]) })).toEqual({ stop: false, notRun: [] });
    });
    it('a spec that failed on main is not counted in the batch', () => {
        const finished = results([true, true, true, false, false, false, false, false, false, false]);
        expect(failFast({ ratio: { failingOnMain: new Set(['s0', 's1', 's2']) }, allSpecs: ids(100), finished }).stop).toBe(false);
        // One red on main leaves two the PR owns: 2 of 10 is within the share, 3 of 10 is not.
        expect(failFast({ ratio: { failingOnMain: new Set(['s0']) }, allSpecs: ids(100), finished }).stop).toBe(false);
        expect(failFast({ ratio: { failingOnMain: new Set(['s9']) }, allSpecs: ids(100), finished }).stop).toBe(true);
    });
    it('the environment stop does not need the ratio input', () => {
        const finished = Array.from({ length: 10 }, (_, i) => ({ spec: `s${i}`, failed: true, ignored: true, environment: true }));
        expect(failFast({ allSpecs: ids(74), finished })).toMatchObject({ stop: true, cause: 'environment_down' });
    });
});

describe('failFast feeds the classifier', () => {
    it('a stopped first pass is a mass failure over the specs that ran, so nothing is re-run', () => {
        const allSpecs = Array.from({ length: 100 }, (_, i) => `s${i}`);
        const finished = [true, true, true, false, false, false, false, false, false, false].map((failed, i) => ({ spec: `s${i}`, failed }));
        expect(failFast({ ratio, allSpecs, finished }).stop).toBe(true);
        const failures = finished.filter((r) => r.failed).map((r) => ({ spec: r.spec, title: 't', kind: 'test' as const, timedOut: false, errorSignature: 'E' }));
        expect(planReruns({ specsRun: finished.length, failures })).toMatchObject({ massFailure: true, rerunSpecs: [] });
    });
});

describe('fail fast does not judge the environment', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
    const entries = (marks: Array<'f' | 'p' | 'i'>) => marks.map((m, i) => ({ spec: `s${i}`, failed: m === 'f', ...(m === 'i' ? { ignored: true } : {}) }));
    const failedWith = (...errors: string[]): SpecResult => ({
        spec: 'a.cy.ts',
        status: 'failed',
        durationMs: 0,
        tests: errors.map((error, i) => ({ title: `t${i}`, status: 'failed' as const, attempts: [{ ms: 0, status: 'failed' as const, error }] })),
    });
    const noAnswer = '`cy.request()` failed trying to load:\n\nhttp://127.0.0.1:5001/p/us-central1/iam-api/x\n\nThe request failed without a response';

    it('classifies a spec red only on a local request that got no answer as environment', () => {
        expect(isEnvironmentFailure(failedWith(noAnswer))).toBe(true);
        expect(isEnvironmentFailure(failedWith(noAnswer.replace('The request failed without a response', 'Error: connect ECONNREFUSED 127.0.0.1:5001')))).toBe(true);
    });
    it('classifies a local request that timed out waiting for an answer as environment, a remote one as not', () => {
        const timedOut = (url: string) => `\`cy.request()\` timed out waiting \`30000ms\` for a response from your server.\n\nThe request we sent was:\n\nMethod: GET\nURL: ${url}\n\nNo response was received within the timeout.`;
        expect(isEnvironmentFailure(failedWith(timedOut('http://127.0.0.1:5001/p/us-central1/iam-api/healthz')))).toBe(true);
        expect(isEnvironmentFailure(failedWith(timedOut('http://localhost:9093/v1/x'), noAnswer))).toBe(true);
        expect(isEnvironmentFailure(failedWith(timedOut('http://api.example.test/x')))).toBe(false);
        expect(isEnvironmentFailure(failedWith(timedOut('http://127.0.0.1:5001/x'), 'AssertionError: expected 3 to equal 4'))).toBe(false);
    });
    it('matches the other loopback spellings: [::1] and localhost with or without a port', () => {
        for (const url of ['http://[::1]:5001/x', 'http://localhost:5001/x', 'http://localhost/x']) expect(isEnvironmentFailure(failedWith(noAnswer.replace('http://127.0.0.1:5001/p/us-central1/iam-api/x', url)))).toBe(true);
    });
    it('stops with cause environment_down when over half of at least 10 finished specs failed on the environment', () => {
        const env = (n: number, f: number) => Array.from({ length: f }, (_, i) => ({ spec: `s${i}`, failed: true, ignored: true, environment: true })).concat(Array.from({ length: n - f }, (_, i) => ({ spec: `s${f + i}`, failed: false, ignored: undefined, environment: undefined } as never)));
        const r = failFast({ ratio, allSpecs: ids(74), finished: env(10, 8) });
        expect(r).toMatchObject({ stop: true, cause: 'environment_down' });
        expect(r.notRun).toHaveLength(64);
        expect(failFast({ ratio, allSpecs: ids(74), finished: env(10, 3) }).stop).toBe(false);
        expect(failFast({ ratio, allSpecs: ids(74), finished: env(9, 9) }).stop).toBe(false);
    });
    it('does not classify a real assertion, a mixed spec, a remote host or a pass', () => {
        expect(isEnvironmentFailure(failedWith('AssertionError: expected 3 to equal 4'))).toBe(false);
        expect(isEnvironmentFailure(failedWith(noAnswer, 'AssertionError: expected 3 to equal 4'))).toBe(false);
        expect(isEnvironmentFailure(failedWith(noAnswer.replace('127.0.0.1', 'api.example.test')))).toBe(false);
        expect(isEnvironmentFailure({ ...failedWith(noAnswer), status: 'passed' })).toBe(false);
    });
    it('ignored specs are out of the batch: 2 ignored and 1 failure in the first 8 judged does not stop', () => {
        expect(failFast({ ratio, allSpecs: ids(74), finished: entries(['i', 'i', 'f', 'p', 'p', 'p', 'p', 'p', 'p', 'p']) }).stop).toBe(false);
    });
    it('the window slides over the judged specs: a failure after the ignored ones still counts in the batch', () => {
        // batch of 8 of 74: ignored specs do not take a place, so failures 9 and 10 of the finish order are still inside it.
        const r = failFast({ ratio, allSpecs: ids(74), finished: entries(['i', 'i', 'i', 'f', 'p', 'p', 'p', 'p', 'p', 'f', 'f']) });
        expect(r.stop).toBe(true);
        expect(r.notRun).toHaveLength(63);
    });
    it('real mass failure still stops: 4 failures in the first 8 judged', () => {
        expect(failFast({ ratio, allSpecs: ids(74), finished: entries(['i', 'f', 'f', 'p', 'f', 'p', 'f']) }).stop).toBe(true);
    });
});
