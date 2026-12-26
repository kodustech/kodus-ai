import type { Given } from '@libs/runtime/contracts/probe-given';
import type { Probe } from '@libs/runtime/probe';

import { reconOnBase } from '../agent/plan-recon';
import { RuntimeAgent } from '../agent/runtime-agent';
import { replayProbe } from './replay';

// An app behind a sign-in, on a machine that masks the token it issues and keeps it (probe.run hold): what every path
// that sends a planned probe must do for the guarded route to answer. A send that forgets the hold gets 401, as the
// marker sent as a token did.

const JSON_BODY = { 'Content-Type': 'application/json' };
const GIVEN: Given = [{ method: 'POST', path: '/login', headers: JSON_BODY, body: '{"email":"probe@example.com"}', capture: { token: '$.accessToken' } }];
const probeOf = (method: 'GET' | 'POST'): Probe => ({
    id: 'settings',
    spec: { kind: 'http', target: { service: 'api', port: 3000 }, method, path: '/settings', headers: { Authorization: 'Bearer {{token}}', ...(method === 'POST' ? JSON_BODY : {}) }, ...(method === 'POST' ? { body: '{}' } : {}), timeoutMs: 10_000 },
    origin: 'agent',
    purpose: 'the settings of a new account',
    expected: '200',
    compare: ['status', 'json'],
});

function machine() {
    const held = new Map<string, Set<string>>();
    const guarded: Array<{ method: string; status: number }> = [];
    const env = {
        reset: async (claim: string) => void held.delete(claim),
        probe: async (claim: string, p: Probe, stepId: string, _evidence?: unknown, hold?: { capture?: { name: string }[]; fill?: { name: string; from: string }[] }) => {
            const spec = p.spec as Extract<Probe['spec'], { kind: 'http' }>;
            const base = { stepId, transport: 'ok', vmHealth: 'ok', imageId: 'img', durationMs: 1, requests: [] };
            const headers = { 'content-type': 'application/json' };
            if (spec.path === '/login') {
                held.set(claim, new Set([...(held.get(claim) ?? []), stepId]));
                return { ...base, http: { status: 200, headers, body: '{"accessToken":"[redacted:jwt]"}' }, ...(hold?.capture ? { held: ['token'] } : {}) };
            }
            const signedIn = hold?.fill?.some((f) => f.name === 'token' && held.get(claim)?.has(f.from));
            const status = signedIn ? 200 : 401;
            guarded.push({ method: spec.method, status });
            return { ...base, http: { status, headers, body: signedIn ? '{"theme":"dark"}' : '{"error":"unauthorized"}' } };
        },
    } as any;
    return { env, guarded };
}

describe('a probe signed in with a token the machine keeps', () => {
    it.each(['GET', 'POST'] as const)('a %s answers signed in on every send of the replay, its warm-ups included', async (method) => {
        const m = machine();
        const step = (async (_n: string, fn: () => Promise<unknown>) => fn()) as any;
        const out = await replayProbe({ run: { runId: 'run-1', attempt: 1 }, index: 0, probe: probeOf(method), given: GIVEN, claims: { base: 'b', pr: 'p' }, pinnedImageId: 'img', env: m.env, step, sleep: async () => undefined });
        expect(out.steps.length).toBeGreaterThanOrEqual(3);
        expect(m.guarded.length).toBeGreaterThan(out.steps.length);
        expect(m.guarded.filter((g) => g.status !== 200)).toEqual([]);
    });

    it('answers signed in on the rehearsal on base, both times', async () => {
        const m = machine();
        const seen = await reconOnBase({ env: m.env, baseClaimId: 'b', probes: [{ entryPoint: 'GET /settings', probe: probeOf('GET'), given: GIVEN } as any], entryPoints: [], stepIdOf: (i, n) => `s${i}-${n}`, canaries: [] });
        expect(seen.answers).toMatchObject([{ status: 200, doubts: [] }]);
        expect(m.guarded.map((g) => g.status)).toEqual([200, 200]);
    });
});

describe('a live plan that stood without a rehearsal', () => {
    it('is not planned again from notes when base raises a doubt', async () => {
        const m = machine();
        let asked = 0;
        // No given: base answers 401, a doubt.
        const plan = { probes: [{ entryPoint: 'GET /settings', probe: probeOf('GET') }], tests: [], claims: [], cannotProve: [] };
        (plan.probes[0].probe.spec as any).headers = {};
        const planner = { live: true, plan: async () => (asked++, { status: 'planned', plan, rejected: [], usage: { inputTokens: 1, outputTokens: 1 } }) } as any;
        const out = await new RuntimeAgent({} as any, m.env, planner).plan({ runId: 'run-1', attempt: 1, organizationId: 'o', runToken: 't', entryPoints: [{ id: 'GET /settings', kind: 'http' } as any], diffSummary: '', baseClaimId: 'b', targets: [{ service: 'api', port: 3000, kind: 'http' }] });
        expect(asked).toBe(1);
        expect(out.probes).toHaveLength(1);
        expect(out.recon).toEqual({ probes: 1, doubts: 1, revised: false });
    });
});
