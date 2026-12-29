import { isWarmupProbe, ProbeSchema, type Probe, WARMUP_PROBE_SUFFIX } from '@libs/runtime/probe';

import { CanaryLeakError } from '../canary/canary';
import type { StepRunner } from './ports';
import { replayProbe, type ReplayArgs, type ReplayResult, replaySequence, SAME_FIRST_STEPS } from './replay';

// Probes replayed in sequence (replay.ts replaySequence): while the first
// undecided probe needs rounds of one side only, the other side starts the
// next probe's rounds. Each probe must still be decided on exactly the rounds,
// and the gate on exactly the steps, it got when the probes were replayed one
// after the other.

const RUN = { runId: '7d0f3c1e-5b8a-4c2e-9f1d-2a3b4c5d6e7f', attempt: 1 };

const probeOf = (id: string): Probe =>
    ProbeSchema.parse({
        id,
        origin: 'agent',
        purpose: id,
        expected: '200',
        compare: ['status'],
        spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'GET', path: `/${id}`, timeoutMs: 1_000 },
    });

/** What a side answers on its n-th round of a probe (1-based): a status, or a machine that did not answer. */
type Answer = number | 'down';
type Script = Record<string, { base: (round: number) => Answer; pr: (round: number) => Answer }>;

const always = (a: Answer) => () => a;
/** Base and PR answer alike: decided after base twice and the PR once. */
const same: Script[string] = { base: always(200), pr: always(200) };
/** The PR answers another status: it repeats once more, PR only (a tail on the PR side). */
const differs: Script[string] = { base: always(400), pr: always(201) };
/** The base's first round after the reset is cold: one more base round (a tail on the base side). */
const coldBase: Script[string] = { base: (n) => (n === 1 ? 404 : 200), pr: always(200) };
/** PR rounds disagree with each other: both sides again. */
const flakyPr: Script[string] = { base: always(200), pr: (n) => (n % 2 === 1 ? 200 : 201) };
/** The PR's first round finds the machine down: the PR again. */
const prDownFirst: Script[string] = { base: always(200), pr: (n) => (n === 1 ? 'down' : 200) };
/** The base varies on the status: undecided. */
const baseVaries: Script[string] = { base: (n) => (n % 2 === 1 ? 200 : 503), pr: always(200) };
/** Main never answers after its reset: the replay stops at this probe. */
const baseDown: Script[string] = { base: always('down'), pr: always(200) };

/** An environment that answers each claim's rounds of a probe from the script, counted per claim and probe. */
function scripted(script: Script, opts: { delay?: (claim: string) => number; started?: string[] } = {}) {
    const seen = new Map<string, number>();
    return {
        reset: async (claim: string) => {
            opts.started?.push(claim);
            const ms = opts.delay?.(claim) ?? 0;
            if (ms) await new Promise((r) => setTimeout(r, ms));
            return { ok: true };
        },
        probe: async (claim: 'base' | 'pr', p: Probe, stepId: string) => {
            const id = isWarmupProbe(p) ? p.id.slice(0, -WARMUP_PROBE_SUFFIX.length) : p.id;
            const key = `${claim}:${id}`;
            const round = isWarmupProbe(p) ? (seen.get(key) ?? 0) + 1 : (seen.set(key, (seen.get(key) ?? 0) + 1), seen.get(key)!);
            const answer = script[id]?.[claim](round) ?? 200;
            if (answer === 'down') return { code: 'vm_unhealthy', stepId, vmHealth: 'unreachable' };
            return {
                stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1,
                http: { status: answer, headers: {}, body: '{}' },
                requests: [{ method: 'GET', route: `/${id}`, status: answer }],
            };
        },
    } as any;
}

const argsOf = (ids: string[], env: unknown, step: StepRunner): ReplayArgs[] =>
    ids.map((id, index) => ({ run: RUN, index, probe: probeOf(id), claims: { base: 'base', pr: 'pr' }, pinnedImageId: 'img', env: env as any, step, sleep: async () => undefined }));

/** What the gate decided on, per probe: the verdict, its reason and every step it read. */
const decided = (r: ReplayResult) => ({
    verdict: r.decision.verdict,
    reason: r.decision.reason,
    findingKind: r.decision.findingKind,
    steps: r.steps.map((s) => [s.side, s.round, s.stepId, JSON.stringify(s.fields), s.transport, s.vmHealth]),
    unreachable: r.unreachable,
});

/** A step runner that records the step names, and how many times rounds started with none running (rounds of wall time). */
function counting() {
    const names: string[] = [];
    let active = 0;
    const count = { waves: 0 };
    const step: StepRunner = (name, fn) => {
        names.push(name);
        if (active++ === 0) count.waves++;
        return fn().finally(() => active--);
    };
    return { names, step, count };
}

/** One probe after the other, as before: each replayed alone with the steps of the earlier ones. */
async function oneAfterTheOther(script: Script, ids: string[]) {
    const { names, step, count } = counting();
    const results: ReplayResult[] = [];
    const prior = [];
    for (const args of argsOf(ids, scripted(script), step)) {
        const r = await replayProbe({ ...args, prior: [...prior] });
        results.push(r);
        prior.push(...r.steps);
        if (r.unreachable) break;
    }
    return { results: results.map(decided), names, waves: count.waves };
}

async function inSequence(script: Script, ids: string[], opts: Parameters<typeof scripted>[1] = {}) {
    const { names, step, count } = counting();
    const results: ReplayResult[] = [];
    for await (const r of replaySequence(argsOf(ids, scripted(script, opts), step))) results.push(r);
    return { results: results.map(decided), names, waves: count.waves };
}

describe('probes replayed in sequence', () => {
    const cases: Array<[string, Script[string][]]> = [
        ['alike, alike', [same, same]],
        ['a PR difference, then alike', [differs, same]],
        ['two PR differences', [differs, differs]],
        ['a cold base, then a PR difference', [coldBase, differs]],
        ['PR rounds that disagree, then a cold base', [flakyPr, coldBase]],
        ['a PR whose machine was down once, then a varying base', [prDownFirst, baseVaries]],
        ['three probes of every kind', [differs, coldBase, flakyPr]],
    ];

    it.each(cases)('decides each probe on the same rounds as one after the other, never in more rounds of wall time: %s', async (_name, kinds) => {
        const ids = kinds.map((_, i) => `p${i}`);
        const script: Script = Object.fromEntries(kinds.map((k, i) => [ids[i], k]));
        const before = await oneAfterTheOther(script, ids);
        const now = await inSequence(script, ids);
        expect(now.results).toEqual(before.results);
        // Every round played is one the gate read: none is played that one after the other did not play.
        expect([...now.names].sort()).toEqual([...before.names].sort());
        expect(now.waves).toBeLessThanOrEqual(before.waves);
    });

    it('a base that never answers stops the replay at the same probe, and no probe ahead plays once main did not answer', async () => {
        for (const kinds of [[differs, baseDown, same], [baseDown, same, same]]) {
            const ids = kinds.map((_, i) => `p${i}`);
            const script: Script = Object.fromEntries(kinds.map((k, i) => [ids[i], k]));
            const before = await oneAfterTheOther(script, ids);
            const now = await inSequence(script, ids);
            expect(now.results).toEqual(before.results);
            expect(now.results.at(-1)?.unreachable).toMatchObject({ side: 'base' });
            expect([...now.names].sort()).toEqual([...before.names].sort());
        }
    });

    it("only the round the next probe started beside main's first unanswered round is played and never read", async () => {
        const ids = ['p0', 'p1', 'p2', 'p3'];
        const script: Script = { p0: coldBase, p1: baseDown, p2: differs, p3: same };
        const before = await oneAfterTheOther(script, ids);
        const now = await inSequence(script, ids);
        expect(now.results).toEqual(before.results);
        expect(before.names.every((n) => now.names.includes(n))).toBe(true);
        // Main's first unanswered round of p1 ran beside p2's first PR round; after it, nothing ahead started.
        expect(now.names.filter((n) => !before.names.includes(n))).toEqual(['probe:2:p2:pr:1']);
    });

    it('starts the next probe on the side the current one no longer needs: two PR differences take five rounds of wall time, not six', async () => {
        const script: Script = { p0: differs, p1: differs };
        const before = await oneAfterTheOther(script, ['p0', 'p1']);
        const now = await inSequence(script, ['p0', 'p1']);
        expect(now.names).toEqual([
            'probe:0:p0:base:1',
            'probe:0:p0:pr:1',
            // The base's second round beside the next probe's first PR round.
            'probe:0:p0:base:2',
            'probe:1:p1:pr:1',
            // The PR repeats the difference while the base starts the next probe.
            'probe:1:p1:base:1',
            'probe:0:p0:pr:2',
            // The next probe's batch ends on the base; its PR repeats once the gate asks it.
            'probe:1:p1:base:2',
            'probe:1:p1:pr:2',
        ]);
        expect(before.waves).toBe(6);
        expect(now.waves).toBe(5);
        expect(now.results.map((r) => r.verdict)).toEqual(['finding', 'finding']);
    });

    it('starts the steps in the same order whichever side ends first, so a resumed workflow numbers them the same', async () => {
        const script: Script = { p0: differs, p1: coldBase, p2: flakyPr };
        const slow = (side: string) => (claim: string) => (claim === side ? 5 : 0);
        const baseSlow = await inSequence(script, ['p0', 'p1', 'p2'], { delay: slow('base') });
        const prSlow = await inSequence(script, ['p0', 'p1', 'p2'], { delay: slow('pr') });
        expect(baseSlow.names).toEqual(prSlow.names);
        expect(baseSlow.results).toEqual(prSlow.results);
    });

    it('plays at most one round per side at a time', async () => {
        const running = { base: 0, pr: 0 };
        let most = 0;
        const env = scripted({ p0: differs, p1: coldBase, p2: differs });
        const reset = env.reset;
        env.reset = async (claim: 'base' | 'pr') => {
            most = Math.max(most, ++running[claim]);
            await new Promise((r) => setTimeout(r, 1));
            const out = await reset(claim);
            running[claim]--;
            return out;
        };
        const step: StepRunner = (_n, fn) => fn();
        for await (const _ of replaySequence(argsOf(['p0', 'p1', 'p2'], env, step))) void _;
        expect(most).toBe(1);
    });

    /** Runs the sequence to its end: the results it yielded, the steps it started, and what it threw. */
    async function drain(ids: string[], env: any, step: StepRunner = (_n, fn) => fn()) {
        const names: string[] = [];
        const seen: ReplayResult[] = [];
        let thrown: unknown;
        try {
            for await (const r of replaySequence(argsOf(ids, env, (name, fn) => (names.push(name), step(name, fn))))) seen.push(r);
        } catch (e) {
            thrown = e;
        }
        return { names, seen, thrown };
    }
    const violationOn = (env: any, side: 'base' | 'pr', id: string) => {
        const probe = env.probe;
        env.probe = async (claim: string, p: Probe, stepId: string) =>
            claim === side && p.id === id ? { code: 'security_violation', claimId: side, signature: 'egress:exfil' } : probe(claim, p, stepId);
        return env;
    };
    const leakOn = (stepName: string): StepRunner => (name, fn) => (name === stepName ? Promise.reject(new CanaryLeakError('probe_output')) : fn());
    /** The base claim's lease is gone on its n-th renewal. */
    const leaseGoneOnBase = (env: any, n: number) => {
        let renewals = 0;
        env.renew = async (claim: string) => (claim === 'base' && ++renewals === n ? { status: 'gone' } : { status: 'renewed', leaseExpiresAt: 'x', hardExpiresAt: 'x', atCeiling: false });
        return env;
    };

    it('a violation in a probe ahead starts no round on its side, not even one the first probe needs there: the replay halts', async () => {
        const { names, seen, thrown } = await drain(['p0', 'p1', 'p2'], violationOn(scripted({ p0: differs, p1: same, p2: same }), 'pr', 'p1'));
        expect(thrown).toMatchObject({ name: 'SecurityViolationError', side: 'pr' });
        // p1's first PR round ran beside p0's second base round; p0's PR never repeats on the flagged claim, and nothing later starts.
        expect(names).toEqual(['probe:0:p0:base:1', 'probe:0:p0:pr:1', 'probe:0:p0:base:2', 'probe:1:p1:pr:1']);
        expect(seen).toEqual([]);
    });

    it.each([
        ['a violation', (env: any) => violationOn(env, 'pr', 'p1'), undefined, 'SecurityViolationError'],
        ['a leak', (env: any) => env, leakOn('probe:1:p1:pr:1'), 'CanaryLeakError'],
    ] as const)("%s in a probe ahead wins over the first probe's own halt (its lease gone)", async (_name, arrange, step, error) => {
        // p0's second base round finds its lease gone beside p1's first PR round.
        const env = arrange(leaseGoneOnBase(scripted({ p0: differs, p1: same }), 2));
        const { thrown, seen } = await drain(['p0', 'p1'], env, step);
        expect(thrown).toMatchObject({ name: error });
        expect(seen).toEqual([]);
    });

    it.each([
        ['a violation', (env: any) => violationOn(env, 'pr', 'p2'), undefined, 'SecurityViolationError'],
        ['a leak', (env: any) => env, leakOn('probe:2:p2:pr:1'), 'CanaryLeakError'],
    ] as const)('%s in a probe ahead wins over a replay about to stop on a side that does not answer', async (_name, arrange, step, error) => {
        // p2's first PR round ran beside main's first unanswered round of p1 (see above): the Run ends halted, not partly tested.
        const env = arrange(scripted({ p0: coldBase, p1: baseDown, p2: same }));
        const { thrown, seen } = await drain(['p0', 'p1', 'p2'], env, step);
        expect(thrown).toMatchObject({ name: error });
        expect(seen.some((r) => r.unreachable)).toBe(false);
    });

    it("a step that throws in a later probe is thrown once the earlier probes are decided (a stopped Run keeps what it decided)", async () => {
        const env = scripted({ p0: differs, p1: same });
        const step: StepRunner = (name, fn) => (name === 'probe:1:p1:base:1' ? Promise.reject(new Error('the step failed for good')) : fn());
        const seen: ReplayResult[] = [];
        await expect(
            (async () => {
                for await (const r of replaySequence(argsOf(['p0', 'p1'], env, step))) seen.push(r);
            })(),
        ).rejects.toThrow('the step failed for good');
        expect(seen.map((r) => r.decision.verdict)).toEqual(['finding']);
    });
});

describe('browser probes that open with steps both sides already stopped at', () => {
    type Steps = Extract<Probe['spec'], { kind: 'browser' }>['steps'];
    const DOOR: Steps = [{ goto: '/menu' }, { waitFor: '[aria-label=dishes]' }];
    const page = (id: string, steps: Steps, extra: { timeoutMs?: number } = {}): Probe =>
        ProbeSchema.parse({ id, origin: 'agent', purpose: id, expected: 'it shows', compare: ['pixels'], spec: { kind: 'browser', steps, viewport: { width: 1280, height: 720 }, timeoutMs: extra.timeoutMs ?? 30_000 } });

    /** A cell whose page never shows an element of `shut` on that side: the step fails and the ones after it are closed out. */
    const cell = (shut: Partial<Record<'base' | 'pr', string>>) =>
        ({
            async reset() {},
            async probe(claim: string, p: Probe, stepId: string) {
                const steps = p.spec.kind === 'browser' ? p.spec.steps : [];
                const never = shut[claim as 'base' | 'pr'];
                const at = never ? steps.findIndex((s) => JSON.stringify(s).includes(never)) : -1;
                return {
                    stepId, executor: 'observer', imageId: 'img', transport: 'ok', vmHealth: 'ok', durationMs: 1, requests: [],
                    browser: {
                        network: [], console: [], videoStartMs: 0,
                        steps: steps.map((s, index) => ({ index, kind: Object.keys(s)[0], ok: at < 0 || index < at, startMs: index, endMs: index + 1, ...(at >= 0 && index >= at ? { error: index === at ? 'timeout' : 'not_run' } : {}) })),
                    },
                };
            },
        }) as any;

    async function play(probes: Array<{ probe: Probe; given?: ReplayArgs['given'] }>, env: any) {
        const { names, step } = counting();
        const args = probes.map(({ probe, given }, index) => ({ ...argsOf([probe.id], env, step)[0], index, probe, ...(given ? { given } : {}) }));
        const results: ReplayResult[] = [];
        for await (const r of replaySequence(args)) results.push(r);
        return { results, played: [...new Set(names.map((n) => n.split(':')[2]))], names };
    }

    it('settles them without a round, with the reason of the one that was played', async () => {
        const { results, played, names } = await play(
            [{ probe: page('list', DOOR) }, { probe: page('sold-out', [...DOOR, { click: '#soda' }]) }, { probe: page('price', [...DOOR, { expectText: ['#price', '10'] }]) }],
            cell({ base: 'dishes', pr: 'dishes' }),
        );
        expect(played).toEqual(['list']);
        expect(names).toHaveLength(3);
        expect(results.map((r) => [r.decision.verdict, r.steps.length])).toEqual([['inconclusive', 3], ['inconclusive', 0], ['inconclusive', 0]]);
        expect(results[2].decision.reason).toBe(`${results[0].decision.reason}; ${SAME_FIRST_STEPS}`);
    });

    it('plays a probe that opens another way, waits longer, or prepares its own data', async () => {
        const given = { requests: [{ method: 'POST', path: '/dishes', body: '{}' }] } as unknown as ReplayArgs['given'];
        const { played } = await play(
            [{ probe: page('list', DOOR) }, { probe: page('home', [{ goto: '/' }, ...DOOR.slice(1)]) }, { probe: page('longer', DOOR, { timeoutMs: 60_000 }) }],
            cell({ base: 'dishes', pr: 'dishes' }),
        );
        expect(played).toEqual(['list', 'home', 'longer']);
        const withData = await play([{ probe: page('list', DOOR) }, { probe: page('seeded', DOOR), given }], cell({ base: 'dishes', pr: 'dishes' }));
        expect(withData.played).toContain('seeded');
    });

    it('plays every probe when only one side stops: that is what the PR changed', async () => {
        const { results, played } = await play([{ probe: page('list', DOOR) }, { probe: page('sold-out', [...DOOR, { click: '#soda' }]) }], cell({ base: 'dishes' }));
        expect(played).toEqual(['list', 'sold-out']);
        expect(results.every((r) => r.steps.length > 0)).toBe(true);
    });
});
