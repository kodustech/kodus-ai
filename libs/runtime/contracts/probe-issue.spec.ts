import { checkPlanSubmission } from './run-plan';

const BROWSER = { kind: 'browser', steps: [{ goto: '/' }, { screenshot: 'home' }], viewport: { width: 1280, height: 720 }, timeoutMs: 30_000 };
const refusal = (spec: unknown, rest: object = {}) =>
    checkPlanSubmission({ probes: [{ entryPoint: 'GET /x', probe: { id: 'home', purpose: 'opens', expected: 'it shows', compare: ['pixels'], spec, ...rest } }] }, { mapped: ['GET /x'], unmappedFiles: [] }).rejected.map((r) => r.reason);

// Behavior (seen on a real PR): a planner was told "spec: Invalid input" three times and its plan was lost with no probe.
describe('what a refused probe is told', () => {
    it('a well formed browser probe is accepted', () => expect(refusal(BROWSER)).toEqual([]));

    it.each([
        ['a field left out', { ...BROWSER, steps: undefined }, 'probe home: spec.steps: Invalid input: expected array, received undefined'],
        ['one value where a step takes two', { ...BROWSER, steps: [{ goto: '/' }, { fill: '#a' }] }, 'probe home: spec.steps.1.fill: must be a list of two, ["selector", "text"]'],
        ['a step no browser takes', { ...BROWSER, steps: [{ goto: '/' }, { hover: '#a' }] }, 'probe home: spec.steps.1: one action a step, one of goto, click, fill, select, press, waitFor, expectText, getAttribute, screenshot'],
        ['two actions in one step', { ...BROWSER, steps: [{ goto: '/', click: '#a' }] }, 'probe home: spec.steps.0: one action a step, one of goto, click, fill, select, press, waitFor, expectText, getAttribute, screenshot'],
        ['a step with the wrong value', { ...BROWSER, steps: [{ goto: '/' }, { waitFor: 500 }] }, 'probe home: spec.steps.1.waitFor: Invalid input: expected string, received number'],
        ['a kind that is none', { ...BROWSER, kind: 'page' }, 'probe home: spec: kind must be http, sql or browser'],
        ['a field it does not have', { ...BROWSER, waitUntil: 'load' }, 'probe home: spec: Unrecognized key: "waitUntil"'],
        ['two things wrong at once', { ...BROWSER, waitUntil: 'load', timeoutMs: 'long' }, 'probe home: spec.timeoutMs: Invalid input: expected number, received string; spec: Unrecognized key: "waitUntil"'],
    ])('%s', (_what, spec, reason) => expect(refusal(spec)).toEqual([reason]));

    it('never repeats what the model wrote as a value or as a key that is no word', () => {
        const [reason] = refusal({ ...BROWSER, 'Bearer s3cr3t-value': true });
        expect(reason).toBe('probe home: spec: Unrecognized key: one that is no word');
        expect(refusal({ ...BROWSER, ghp_a1B2c3D4e5F6: true })).toEqual(['probe home: spec: Unrecognized key: one that is no word']);
        const http = { kind: 'http', target: { service: 'web', port: 3000 }, method: 'GET', path: '/x', timeoutMs: 1_000 };
        const [header] = refusal({ ...http, headers: { s3cr3tvalue: 7 } });
        expect(header).toBe('probe home: spec.headers.*: Invalid input: expected string, received number');
    });
});
