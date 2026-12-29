import type { PlannedProbe } from '@libs/runtime/contracts/run-plan';

import { reconOnBase } from './plan-recon';
import { BROWSER_REHEARSAL_LIMITS, BrowserRehearsal } from './plan-recon-browser';

type Step = Record<string, string | string[]>;
const planned = (id: string, steps: Step[]): PlannedProbe =>
    ({ entryPoint: 'GET /results', probe: { id, purpose: 'p', expected: 'e', origin: 'agent', compare: ['pixels'], spec: { kind: 'browser', steps, viewport: { width: 1280, height: 720 }, timeoutMs: 60_000 } } }) as unknown as PlannedProbe;

/** A screen that has `there`, and whose main region reads `text`. */
function screen(there: string[], text: string) {
    const sent: Step[][] = [];
    const probe = jest.fn(async (_claim: string, p: { spec: { steps: Step[] } }, stepId: string, evidence?: { capture: string[] }) => {
        // As the cell (internal/agent/browser.go playsBrowser): a page opens only for a step that asks for the browser capture.
        if (!evidence?.capture.includes('browser')) return { code: 'transport_lost', stepId, browserRefusal: 'runner_unavailable' };
        sent.push(p.spec.steps);
        let failed = false;
        const steps = p.spec.steps.map((step, index) => {
            const [kind, v] = Object.entries(step)[0];
            const base = { index, kind, startMs: 0, endMs: 0 };
            if (failed) return { ...base, ok: false, error: 'skipped' };
            if (kind === 'waitFor' && !there.includes(v as string)) return (failed = true), { ...base, ok: false, error: 'not_found' };
            if (kind === 'expectText' && !text.includes(v[1])) return (failed = true), { ...base, ok: false, error: 'mismatch', value: text };
            return { ...base, ok: true, ...(kind === 'expectText' ? { value: text } : {}) };
        });
        return { stepId, transport: 'ok', browser: { steps, network: [], console: [] } };
    });
    return { env: { probe, exec: jest.fn() }, sent };
}

const play = (env: unknown, probes: PlannedProbe[], browser?: BrowserRehearsal, added = false) =>
    reconOnBase({ env: env as never, baseClaimId: 'c', probes, entryPoints: [{ id: 'GET /results', added } as never], stepIdOf: (i, n) => `s-${i}-${n}`, canaries: [], ...(browser ? { browser } : {}) }).then((r) => r.answers);

describe('the rehearsal of browser probes on base', () => {
    const EMPTY = 'Retorno do tráfego pago\n\nSem dados no período';

    // Behavior (2026-12-28): five probes waited for a card the screen draws only for an account with data, on every round of both sides.
    it('a step that never comes is told with what the screen shows instead, and is waited for once for all the probes that share it', async () => {
        const s = screen([], EMPTY);
        const answers = await play(s.env, [planned('a', [{ goto: '/results' }, { waitFor: '#numbers button' }, { click: '#numbers button' }]), planned('b', [{ goto: '/results' }, { waitFor: '#numbers button' }, { screenshot: 'x' }])], new BrowserRehearsal());
        expect(answers.map((a) => [a.probeId, a.bodyStart])).toEqual([
            ['a', 'Retorno do tráfego pago Sem dados no período'],
            ['b', 'Retorno do tráfego pago Sem dados no período'],
        ]);
        for (const a of answers) {
            expect(a.doubts).toEqual([
                'on base step 2 (waitFor "#numbers button") never came: bodyStart is what the screen shows instead. Test what it shows, make the data the step needs with given, or cannotProve; keep the step only when the PR adds it',
            ]);
        }
        expect(s.sent).toHaveLength(2);
        expect(s.sent[1]).toEqual([{ goto: '/results' }, { expectText: [expect.stringContaining('main'), expect.any(String)] }]);
    });

    it.each([
        ['a quick screen', 60_000, 4_000, 18_000],
        ['a slow screen keeps the probe\'s own time at most', 60_000, 40_000, 60_000],
    ])('the look at the stopped screen does not wait the whole 30 s again: %s', async (_name, timeoutMs, drawnAt, given) => {
        const s = screen([], EMPTY);
        const times: number[] = [];
        const timed = s.env.probe.getMockImplementation()!;
        s.env.probe.mockImplementation(async (claim, p, stepId, evidence) => {
            times.push((p as unknown as { spec: { timeoutMs: number } }).spec.timeoutMs);
            const r = await timed(claim, p, stepId, evidence);
            if ('browser' in r && r.browser) r.browser.steps[0].endMs = drawnAt;
            return r;
        });
        await play(s.env, [planned('a', [{ goto: '/results' }, { waitFor: '#numbers button' }])], new BrowserRehearsal());
        expect(times).toEqual([timeoutMs, given]);
    });

    it('a text base does not show is told with the text it shows, in one play', async () => {
        const s = screen([], EMPTY);
        const [a] = await play(s.env, [planned('a', [{ goto: '/results' }, { expectText: ['main', 'R$ 10'] }])], new BrowserRehearsal());
        expect(a.doubts).toEqual(['on base step 2 (expectText "main") reads the text in bodyStart, not the one expected: expect text base shows']);
        expect(a.bodyStart).toBe('Retorno do tráfego pago Sem dados no período');
        expect(s.sent).toHaveLength(1);
    });

    // Behavior (2026-12-28): the machine refused every screen in 0.1 s, and the rehearsal reported three probes and no doubt.
    it('a screen the machine did not play is no doubt, and is said', async () => {
        const probe = jest.fn(async (_claim: string, _p: unknown, stepId: string) => ({ code: 'transport_lost', stepId, browserRefusal: 'runner_unavailable' }));
        const answers = await play({ probe, exec: jest.fn() }, [planned('a', [{ goto: '/results' }, { waitFor: '#x' }])], new BrowserRehearsal());
        expect(answers).toEqual([{ probeId: 'a', request: 'browser', doubts: [], error: 'transport_lost: runner_unavailable' }]);
    });

    it('a probe that passed, or that the planner kept after its doubt, is not played or doubted again', async () => {
        const s = screen(['#ok'], EMPTY);
        const browser = new BrowserRehearsal();
        const plan = [planned('good', [{ goto: '/results' }, { waitFor: '#ok' }]), planned('kept', [{ goto: '/results' }, { waitFor: '#new' }])];
        expect((await play(s.env, plan, browser)).map((a) => a.doubts.length)).toEqual([0, 1]);
        const before = s.sent.length;
        expect((await play(s.env, plan, browser)).map((a) => a.doubts.length)).toEqual([0, 0]);
        expect(s.sent).toHaveLength(before);
    });

    it('doubts nothing on a page the PR adds, when the machine gives no browser result, or past its plays', async () => {
        const missing = (i: number) => planned(`p${i}`, [{ goto: '/results' }, { waitFor: `#n${i}` }]);
        const s = screen([], EMPTY);
        expect((await play(s.env, [missing(0)], new BrowserRehearsal(), true))[0].doubts).toEqual([]);
        expect(s.sent).toEqual([]);
        const lost = { probe: jest.fn(async (_c: string, _p: unknown, stepId: string) => ({ code: 'timeout', stepId })), exec: jest.fn() };
        expect((await play(lost, [missing(0)], new BrowserRehearsal()))[0].doubts).toEqual([]);
        const many = await play(s.env, Array.from({ length: 10 }, (_, i) => missing(i)), new BrowserRehearsal());
        expect(s.sent).toHaveLength(BROWSER_REHEARSAL_LIMITS.plays);
        expect(many.at(-1)!.doubts).toEqual([]);
    });

    it('the same steps under another fixed date are another screen, and a cut never leaves half an emoji', async () => {
        const s = screen([], EMPTY);
        const at = (id: string, clock: string) => {
            const p = planned(id, [{ goto: '/results' }, { waitFor: `#${'n'.repeat(87)}\u{1F600}` }]);
            return { ...p, probe: { ...p.probe, spec: { ...p.probe.spec, clock } } } as PlannedProbe;
        };
        const answers = await play(s.env, [at('a', '2026-01-01T00:00:00Z'), at('b', '2026-02-01T00:00:00Z')], new BrowserRehearsal());
        expect(s.sent).toHaveLength(4);
        for (const a of answers) expect(a.doubts[0].isWellFormed()).toBe(true);
    });

    it('plays no browser probe where the plan is not made beside the machine', async () => {
        const s = screen([], EMPTY);
        expect(await play(s.env, [planned('a', [{ goto: '/results' }, { waitFor: '#x' }])])).toEqual([]);
        expect(s.sent).toEqual([]);
    });
});
