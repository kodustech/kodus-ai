import { InvalidEvidenceKeyError } from '@libs/runtime/contracts/evidence';
import type { ProbeVerdict, ReplayLane } from '@libs/runtime/run';

import {
    evidenceImageExpiryOf,
    evidenceImageTokenHash,
    evidenceImageUrl,
    isEvidenceImageToken,
    isEvidenceImageType,
    isImageKeyOf,
    screenshotEvidenceKey,
    screenshotPairOf,
} from './evidence-image-link';

const BASE_STEP = '11111111-1111-4111-8111-111111111111';
const PR_STEP = '22222222-2222-4222-8222-222222222222';

type Step = NonNullable<ReplayLane['browser']>['steps'][number];
const step = (index: number, patch: Partial<Step> = {}): Step => ({ index, kind: 'click', label: 'click #x', ok: true, startMs: index * 10, endMs: index * 10 + 5, ...patch });
const lane = (side: 'base' | 'pr', stepId: string, steps: Step[]): ReplayLane => ({
    side,
    round: 1,
    stepId,
    events: [],
    captured: { requests: false, logs: false, db: false, outbound: false },
    artifacts: [],
    truncated: false,
    browser: { steps, console: [], network: [], truncated: false },
});
const verdict = (base: Step[], pr: Step[], firstStepDifference?: number): Pick<ProbeVerdict, 'lanes'> => ({
    lanes: { base: lane('base', BASE_STEP, base), pr: lane('pr', PR_STEP, pr), ...(firstStepDifference !== undefined ? { firstStepDifference } : {}) },
});

describe('screenshotPairOf: which screenshots the comment shows', () => {
    it('takes the step whose screenshot changed the most', () => {
        const v = verdict(
            [step(0, { screenshot: 'screenshot-0' }), step(2, { screenshot: 'screenshot-1' })],
            [step(0, { screenshot: 'screenshot-0', pixeldiff: 'pixeldiff-0', ratio: 0.01 }), step(2, { screenshot: 'screenshot-1', pixeldiff: 'pixeldiff-1', ratio: 0.2 })],
        );
        expect(screenshotPairOf(v)).toEqual({ base: { stepId: BASE_STEP, type: 'screenshot-1' }, pr: { stepId: PR_STEP, type: 'screenshot-1' } });
    });

    it('else the last screenshot at or before the first step where the sides part', () => {
        const v = verdict(
            [step(0, { screenshot: 'screenshot-0' }), step(1), step(3, { screenshot: 'screenshot-1' })],
            [step(0, { screenshot: 'screenshot-0' }), step(1, { ok: false }), step(3, { screenshot: 'screenshot-1' })],
            1,
        );
        expect(screenshotPairOf(v)).toEqual({ base: { stepId: BASE_STEP, type: 'screenshot-0' }, pr: { stepId: PR_STEP, type: 'screenshot-0' } });
    });

    it('else the last screenshot, with the side that has none left out', () => {
        const v = verdict([step(0), step(1)], [step(0), step(1, { screenshot: 'screenshot-0' })]);
        expect(screenshotPairOf(v)).toEqual({ pr: { stepId: PR_STEP, type: 'screenshot-0' } });
    });

    it('nothing for a probe without a browser lane or without a screenshot', () => {
        expect(screenshotPairOf({})).toBeUndefined();
        expect(screenshotPairOf(verdict([step(0)], [step(0)]))).toBeUndefined();
    });

    it('never picks a type that is not a screenshot (a pixel diff, a trace, a HAR, logs)', () => {
        const v = verdict([step(0, { screenshot: 'pixeldiff-0' as any })], [step(0, { screenshot: 'har' as any })]);
        expect(screenshotPairOf(v)).toBeUndefined();
    });
});

describe('only screenshots get a public link', () => {
    it.each(['screenshot-0', 'screenshot-9'])('%s is an image type', (t) => expect(isEvidenceImageType(t)).toBe(true));
    it.each(['logs', 'db', 'cast', 'video', 'trace', 'har', 'output', 'input', 'app_log', 'proxy_log', 'suite-artifact', 'pixeldiff-0', 'screenshot', 'screenshot-10'])(
        '%s is not',
        (t) => expect(isEvidenceImageType(t)).toBe(false),
    );

    it('the key is built for the given org and Run, and refuses a non-image type or a step that is no uuid', () => {
        const scope = { organizationId: 'org-a', runId: 'run-1' };
        expect(screenshotEvidenceKey(scope, 'pr', { stepId: PR_STEP, type: 'screenshot-3' })).toBe(`org-a/run-1/pr/${PR_STEP}/screenshot-3`);
        expect(() => screenshotEvidenceKey(scope, 'pr', { stepId: PR_STEP, type: 'har' as any })).toThrow(InvalidEvidenceKeyError);
        expect(() => screenshotEvidenceKey(scope, 'pr', { stepId: '../../org-b', type: 'screenshot-0' })).toThrow();
    });

    it('a stored link names one image of its own org and Run, or it is not served', () => {
        const ok = { organizationId: 'org-a', runId: 'run-1', evidenceKey: `org-a/run-1/pr/${PR_STEP}/screenshot-0` };
        expect(isImageKeyOf(ok)).toBe(true);
        expect(isImageKeyOf({ ...ok, evidenceKey: `org-b/run-1/pr/${PR_STEP}/screenshot-0` })).toBe(false);
        expect(isImageKeyOf({ ...ok, evidenceKey: `org-a/run-2/pr/${PR_STEP}/screenshot-0` })).toBe(false);
        expect(isImageKeyOf({ ...ok, evidenceKey: `org-a/run-1/pr/${PR_STEP}/har` })).toBe(false);
        expect(isImageKeyOf({ ...ok, evidenceKey: `org-a/run-1/setup/${PR_STEP}/screenshot-0` })).toBe(false);
        expect(isImageKeyOf({ ...ok, evidenceKey: `org-a/run-1/pr/${PR_STEP}/screenshot-0/x` })).toBe(false);
    });
});

describe('tokens and URLs', () => {
    it('a token is 43 base64url characters; the store keys it by its SHA-256', () => {
        const token = 'A'.repeat(42) + '_';
        expect(isEvidenceImageToken(token)).toBe(true);
        expect(isEvidenceImageToken(token + 'x')).toBe(false);
        expect(isEvidenceImageToken('A'.repeat(42) + '/')).toBe(false);
        expect(isEvidenceImageToken(undefined)).toBe(false);
        expect(evidenceImageTokenHash(token)).toMatch(/^[0-9a-f]{64}$/);
        expect(evidenceImageTokenHash(token)).not.toContain(token);
    });

    it('the URL is the API public origin plus the token, nothing from a missing or odd origin', () => {
        const token = 'b'.repeat(43);
        expect(evidenceImageUrl('https://api.kodus.test/', token)).toBe(`https://api.kodus.test/runtime/public/evidence/${token}`);
        expect(evidenceImageUrl('', token)).toBeUndefined();
        expect(evidenceImageUrl('ftp://api.kodus.test', token)).toBeUndefined();
        expect(evidenceImageUrl('https://api.kodus.test/"><x', token)).toBeUndefined();
        expect(evidenceImageUrl('https://api.kodus.test', 'short')).toBeUndefined();
    });

    it('expires with the evidence retention, counted from the Run request', () => {
        expect(evidenceImageExpiryOf('2026-12-01T00:00:00.000Z')?.toISOString()).toBe('2026-12-31T00:00:00.000Z');
        expect(evidenceImageExpiryOf('not a date')).toBeUndefined();
    });
});
