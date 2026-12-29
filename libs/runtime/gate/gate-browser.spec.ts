import { BROWSER_NOT_REACHED, decideProbe, GateStep, isMeasureField, SCREENSHOT_NOT_COMPARED } from './gate';

// Browser probes (ADR-017): pixels alone show a visual change, never a
// behavioral regression. They are measured only when the step outcomes agree.

const IMAGE = 'img-1';
let n = 0;
const step = (side: 'base' | 'pr', round: number, fields: Record<string, string>): GateStep => ({
    stepId: `b${++n}`,
    probeId: 'orders-page',
    side,
    round,
    executor: 'observer',
    imageId: IMAGE,
    transport: 'ok',
    vmHealth: 'ok',
    timedOut: false,
    fields,
    expectedHolds: true,
});
const decide = (steps: GateStep[], opts: { knownUnstableFields?: string[] } = {}) => decideProbe(steps, { pinnedImageId: IMAGE, ...opts });
const OK = 'ok,ok,ok';

describe('decideProbe with browser pixel diffs', () => {
    it('a screen that changed in every PR round, with the same steps, is an inconclusive visual change', () => {
        const d = decide([
            step('base', 1, { steps: OK, 'pixels.2': 'same' }),
            step('base', 2, { steps: OK, 'pixels.2': 'same' }),
            step('pr', 1, { steps: OK, 'pixels.2': 'changed' }),
            step('pr', 2, { steps: OK, 'pixels.2': 'changed' }),
        ]);
        expect(d).toMatchObject({ verdict: 'inconclusive', reason: 'Visual change only. Is this appearance change intended?', differingFields: ['pixels.2'], maskedFields: [] });
        expect(d).not.toHaveProperty('findingKind');
    });

    it('repeats a pixel-only difference before showing it as a stable visual change', () => {
        const d = decide([
            step('base', 1, { steps: OK, 'pixels.2': 'same' }),
            step('base', 2, { steps: OK, 'pixels.2': 'same' }),
            step('pr', 1, { steps: OK, 'pixels.2': 'changed' }),
        ]);
        expect(d).toMatchObject({ kind: 'more_rounds', base: 0, pr: 1 });
    });

    it('a stable behavior difference still proves a finding alongside pixels', () => {
        const d = decide([
            step('base', 1, { steps: OK, 'network.0.status': '200', 'pixels.2': 'same' }),
            step('base', 2, { steps: OK, 'network.0.status': '200', 'pixels.2': 'same' }),
            step('pr', 1, { steps: OK, 'network.0.status': '500', 'pixels.2': 'changed' }),
            step('pr', 2, { steps: OK, 'network.0.status': '500', 'pixels.2': 'changed' }),
        ]);
        expect(d).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change', differingFields: ['network.0.status', 'pixels.2'] });
        expect(d).toHaveProperty('reason', 'stable base, stable PR, and they differ');
    });

    // Seen live: main's baseline round is always `same`; the later rounds had no diff, and each browser probe played a third base round.
    it("asks for no third base round when only the baseline's screenshot measure is missing from the warm round", () => {
        const cold = (s: GateStep): GateStep => ({ ...s, warmup: true });
        const d = decide([cold(step('base', 1, { steps: OK, 'step.1.value': 'Orders', 'pixels.2': 'same' })), step('base', 2, { steps: OK, 'step.1.value': 'Orders' }), cold(step('pr', 1, { steps: OK, 'step.1.value': 'Orders' }))]);
        expect(d).toMatchObject({ kind: 'verdict', verdict: 'inconclusive', reason: SCREENSHOT_NOT_COMPARED });
        expect(d).not.toHaveProperty('coldStart');
    });

    it('still asks for one when the text read, or a measure both rounds have, differs in the cold round', () => {
        const cold = (s: GateStep): GateStep => ({ ...s, warmup: true });
        const pr = cold(step('pr', 1, { steps: OK, 'step.1.value': 'Orders' }));
        expect(decide([cold(step('base', 1, { steps: OK, 'step.1.value': 'Loading', 'pixels.2': 'same' })), step('base', 2, { steps: OK, 'step.1.value': 'Orders' }), pr])).toMatchObject({ kind: 'more_rounds', base: 1, pr: 0 });
        expect(decide([cold(step('base', 1, { steps: OK, 'step.1.value': 'Orders', 'pixels.2': 'same' })), step('base', 2, { steps: OK, 'step.1.value': 'Orders', 'pixels.2': 'changed' }), pr])).toMatchObject({ kind: 'more_rounds', base: 1, pr: 0 });
    });

    it('a changed build identity cannot turn pixels alone into a regression', () => {
        const d = decide([
            step('base', 1, { steps: OK, 'json.sha': 'base-sha', 'pixels.2': 'same' }),
            step('base', 2, { steps: OK, 'json.sha': 'base-sha', 'pixels.2': 'same' }),
            step('pr', 1, { steps: OK, 'json.sha': 'pr-sha', 'pixels.2': 'changed' }),
            step('pr', 2, { steps: OK, 'json.sha': 'pr-sha', 'pixels.2': 'changed' }),
        ]);
        expect(d).toMatchObject({ verdict: 'inconclusive', reason: 'Visual change only. Is this appearance change intended?', differingFields: ['pixels.2'] });
    });

    it('when the steps differ, the step outcome is the finding and the pixels are set aside', () => {
        const d = decide([
            step('base', 1, { steps: OK, 'pixels.2': 'same' }),
            step('base', 2, { steps: OK, 'pixels.2': 'same' }),
            step('pr', 1, { steps: 'ok,ok,fail:mismatch', 'pixels.2': 'changed' }),
            step('pr', 2, { steps: 'ok,ok,fail:mismatch', 'pixels.2': 'changed' }),
        ]);
        expect(d).toMatchObject({ verdict: 'finding', differingFields: ['steps'] });
    });

    // Behavior (seen on a real PR): a button only the picture showed was "same result", because no picture was ever compared.
    it('a round the cell could not measure is "not compared": never a difference, never the same', () => {
        const d = decide([
            step('base', 1, { steps: OK, 'pixels.2': 'same' }),
            step('base', 2, { steps: OK, 'pixels.2': 'same' }),
            step('pr', 1, { steps: OK }),
            step('pr', 2, { steps: OK }),
        ]);
        expect(d).toMatchObject({ verdict: 'inconclusive', reason: SCREENSHOT_NOT_COMPARED, differingFields: [] });
        expect(decide([step('base', 1, { steps: OK, 'pixels.2': 'same' }), step('base', 2, { steps: OK }), step('pr', 1, { steps: OK })])).toMatchObject({ verdict: 'inconclusive', reason: SCREENSHOT_NOT_COMPARED });
        // Main's second round lost its measure: a picture the PR changed is not hidden by it.
        expect(decide([step('base', 1, { steps: OK, 'pixels.2': 'same' }), step('base', 2, { steps: OK }), step('pr', 1, { steps: OK, 'pixels.2': 'changed' })])).toMatchObject({ verdict: 'inconclusive', reason: SCREENSHOT_NOT_COMPARED });
    });

    it('a text that differs decides, whatever the picture', () => {
        const d = decide([
            step('base', 1, { steps: OK, 'step.1.value': 'Menu', 'pixels.2': 'same' }),
            step('base', 2, { steps: OK, 'step.1.value': 'Menu' }),
            step('pr', 1, { steps: OK, 'step.1.value': 'Menu A A' }),
            step('pr', 2, { steps: OK, 'step.1.value': 'Menu A A' }),
        ]);
        expect(d).toMatchObject({ verdict: 'finding', differingFields: ['step.1.value'] });
    });

    it('a probe that asks for no picture keeps its verdict', () => {
        expect(decide([step('base', 1, { steps: OK }), step('base', 2, { steps: OK }), step('pr', 1, { steps: OK })])).toMatchObject({ verdict: 'not_reproduced' });
    });

    it('a screen that varies between main\'s own rounds is masked, not a finding', () => {
        const d = decide([
            step('base', 1, { steps: OK, 'pixels.2': 'same' }),
            step('base', 2, { steps: OK, 'pixels.2': 'changed' }),
            step('pr', 1, { steps: OK, 'pixels.2': 'changed' }),
            step('pr', 2, { steps: OK, 'pixels.2': 'changed' }),
        ]);
        expect(d).toMatchObject({ verdict: 'not_reproduced', maskedFields: ['pixels.2'] });
    });

    it('steps that vary on main make the probe inconclusive (the verdict rests on them)', () => {
        const d = decide([step('base', 1, { steps: OK }), step('base', 2, { steps: 'ok,fail:timeout,fail:skipped' }), step('pr', 1, { steps: OK }), step('pr', 2, { steps: OK })]);
        expect(d).toMatchObject({ verdict: 'inconclusive' });
    });

    it('only pixel fields are measures', () => {
        expect(isMeasureField('pixels.2')).toBe(true);
        expect(isMeasureField('steps')).toBe(false);
        expect(isMeasureField('step.3.value')).toBe(false);
    });

    it('empty observer fields stay inconclusive without inventing a visual change', () => {
        const d = decide([step('base', 1, {}), step('base', 2, {}), step('pr', 1, {}), step('pr', 2, {})]);
        expect(d).toMatchObject({ verdict: 'inconclusive', differingFields: [] });
        expect(d.reason).not.toBe('Visual change only. Is this appearance change intended?');
    });

    it('unhealthy pixel evidence cannot become a visual change', () => {
        const last = step('pr', 2, { steps: OK, 'pixels.2': 'changed' });
        const steps = [step('base', 1, { steps: OK, 'pixels.2': 'same' }), step('base', 2, { steps: OK, 'pixels.2': 'same' }), step('pr', 1, { steps: OK, 'pixels.2': 'changed' })];
        // One round lost on the link is repeated, never read.
        expect(decideProbe([...steps, { ...last, transport: 'lost' as const }], { pinnedImageId: last.imageId })).toMatchObject({ kind: 'more_rounds', pr: 1 });
        const d = decide([...steps, { ...last, timedOut: true }]);
        expect(d).toMatchObject({ verdict: 'inconclusive', differingFields: [] });
        expect(d.reason).not.toBe('Visual change only. Is this appearance change intended?');
    });
});

describe('decideProbe with a browser round that never reached the page', () => {
    // The runner failed before the first step played (a test-user login that did not hold, a page that never loaded): every
    // step is closed out as failed on both sides. Nothing of the app was exercised, so the equal failure says nothing about it.
    const NEVER_PLAYED = 'fail:error,fail:skipped,fail:skipped,fail:skipped';
    const failed = (s: GateStep) => ({ ...s, expectedHolds: false });

    it('a first step that fails on every round of both sides is inconclusive, never a pre-existing failure', () => {
        const d = decide([
            failed(step('base', 1, { steps: NEVER_PLAYED })),
            failed(step('base', 2, { steps: NEVER_PLAYED })),
            failed(step('pr', 1, { steps: NEVER_PLAYED })),
        ]);
        expect(d).toMatchObject({ verdict: 'inconclusive', reason: BROWSER_NOT_REACHED });
    });

    it('a timed-out first step on every round is the same: the page was never reached', () => {
        const d = decide([
            failed(step('base', 1, { steps: 'fail:timeout,fail:skipped' })),
            failed(step('base', 2, { steps: 'fail:timeout,fail:skipped' })),
            failed(step('pr', 1, { steps: 'fail:timeout,fail:skipped' })),
        ]);
        expect(d).toMatchObject({ verdict: 'inconclusive', reason: BROWSER_NOT_REACHED });
    });

    it('the page reached on both sides and a later step failing the same way is still a pre-existing failure', () => {
        const d = decide([
            failed(step('base', 1, { steps: 'ok,ok,fail:mismatch' })),
            failed(step('base', 2, { steps: 'ok,ok,fail:mismatch' })),
            failed(step('pr', 1, { steps: 'ok,ok,fail:mismatch' })),
        ]);
        expect(d).toMatchObject({ verdict: 'pre_existing' });
    });

    it.each(['not_found', 'timeout'])('an element that never came on either side (%s) says nothing of the PR', (error) => {
        const steps = `ok,ok,fail:${error},fail:skipped`;
        const d = decide([failed(step('base', 1, { steps })), failed(step('base', 2, { steps })), failed(step('pr', 1, { steps }))]);
        expect(d).toMatchObject({ verdict: 'inconclusive', reason: 'the browser could not go on, on either side: what a step needs was not on the page, or something was over it (step 3)' });
    });
});

describe('what a page does beside its steps (console, network)', () => {
    const OKS = { steps: OK, 'step.1.value': 'Orders' };
    // Seen live: every browser probe of a Run showed the same page on both sides and was thrown away as main's own noise.
    it('main that varies on them still decides on what the page showed', () => {
        const d = decide([
            step('base', 1, { ...OKS, console: '95', network: '["GET /a 200"]' }),
            step('base', 2, { ...OKS, console: '93', network: '["GET /a 200","GET /b 200"]' }),
            step('pr', 1, { ...OKS, console: '94', network: '["GET /b 200"]' }),
        ]);
        expect(d).toMatchObject({ kind: 'verdict', verdict: 'not_reproduced' });
    });

    // Behavior: the page looks the same, but a call it makes answers 500 on every round of the PR and never on main.
    it('a request main always answers and the PR always fails is a finding, however much the rest varies', () => {
        const base = [step('base', 1, { ...OKS, network: '["GET /a 200","GET /poll 200"]' }), step('base', 2, { ...OKS, network: '["GET /a 200"]' })];
        const pr = (...lines: string[]) => lines.map((network, i) => step('pr', i + 1, { ...OKS, network }));
        expect(decide([...base, ...pr('["GET /a 500","GET /poll 200"]', '["GET /a 502"]')])).toMatchObject({ kind: 'verdict', verdict: 'finding', differingFields: ['network'] });
        expect(decide([...base, ...pr('["GET /a 500"]', '["GET /a 200"]')])).toMatchObject({ kind: 'verdict', verdict: 'not_reproduced' });
        // Earlier Runs saw main's requests vary and this one did not: the request the PR breaks is still compared, another difference is not.
        const same = [1, 2].map((round) => step('base', round, { ...OKS, network: '["GET /a 200"]' }));
        const known = { knownUnstableFields: ['network'] };
        expect(decide([...same, ...pr('["GET /a 500"]', '["GET /a 500"]')], known)).toMatchObject({ kind: 'verdict', verdict: 'finding', differingFields: ['network'] });
        expect(decide([...same, ...pr('["GET /a 200","GET /b 200"]', '["GET /a 200","GET /b 200"]')], known)).toMatchObject({ kind: 'verdict', verdict: 'not_reproduced' });
        // A list that is not one, whole, names no request.
        for (const cut of ['["GET /a 500","GET /po', '{"GET /a 500":1}', '["GET /a 500",7]']) {
            expect(decide([...base, ...pr(cut, cut)])).toMatchObject({ kind: 'verdict', verdict: 'not_reproduced' });
        }
        // Main made it on one round only: nothing steady to compare with.
        expect(decide([...base, ...pr('["GET /a 200","GET /poll 500"]', '["GET /a 200","GET /poll 500"]')])).toMatchObject({ kind: 'verdict', verdict: 'not_reproduced' });
    });

    it('a page that broke is a finding, whatever the console says', () => {
        const d = decide([
            step('base', 1, { steps: OK, console: '95' }),
            step('base', 2, { steps: OK, console: '93' }),
            step('pr', 1, { steps: 'ok,failed', console: '94' }),
            step('pr', 2, { steps: 'ok,failed', console: '96' }),
        ]);
        expect(d).toMatchObject({ kind: 'verdict', verdict: 'finding' });
    });

    it('errors on a console that was clean on main are still compared', () => {
        const d = decide([step('base', 1, { ...OKS, console: '0' }), step('base', 2, { ...OKS, console: '0' }), step('pr', 1, { ...OKS, console: '3' }), step('pr', 2, { ...OKS, console: '3' })]);
        expect(d).toMatchObject({ kind: 'verdict', verdict: 'finding', differingFields: ['console'] });
    });

    const consoles = (base: string[], pr: string[]) =>
        decide([...base.map((console, i) => step('base', i + 1, { ...OKS, console })), ...pr.map((console, i) => step('pr', i + 1, { ...OKS, console }))]);

    it('two counts that are close are one page logging a little more or less, and the console is named as set aside', () => {
        expect(consoles(['95', '95'], ['94', '94'])).toMatchObject({ verdict: 'not_reproduced', maskedFields: ['console'] });
        expect(consoles(['95', '95'], ['70', '120'])).toMatchObject({ verdict: 'not_reproduced', maskedFields: ['console'] });
        expect(consoles(['3', '3'], ['3', '3'])).toMatchObject({ verdict: 'not_reproduced', maskedFields: [] });
    });

    it('a page that logged 1 error on main and logs 40 on every round of the PR is a finding', () => {
        expect(consoles(['1', '1'], ['40', '40'])).toMatchObject({ verdict: 'finding', differingFields: ['console'] });
        expect(consoles(['40', '40'], ['1', '1'])).toMatchObject({ verdict: 'finding', differingFields: ['console'] });
        // The PR's count also varies, far from main's: still a change.
        expect(consoles(['1', '1'], ['40', '41'])).toMatchObject({ verdict: 'finding', differingFields: ['console'] });
    });

    it('a request that answered 200 on main and answers 500 on the PR is still compared', () => {
        const d = decide([step('base', 1, { ...OKS, network: '["GET /a 200"]' }), step('base', 2, { ...OKS, network: '["GET /a 200"]' }), step('pr', 1, { ...OKS, network: '["GET /a 500"]' }), step('pr', 2, { ...OKS, network: '["GET /a 500"]' })]);
        expect(d).toMatchObject({ kind: 'verdict', verdict: 'finding', differingFields: ['network'] });
    });
});
