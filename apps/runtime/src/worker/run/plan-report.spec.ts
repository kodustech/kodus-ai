import { HmacCanaryVault } from '../canary/canary';
import type { AgentPlan } from '../agent/runtime-agent';
import { PLAN_REPORT_MAX_BYTES, planReportOf } from './plan-report';

// The plan block of a Run's report: what the planner planned, readable without logs and safe to keep.

const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

const httpProbe = (id: string, over: Record<string, unknown> = {}) => ({
    probe: {
        id,
        purpose: 'p',
        expected: '200',
        compare: ['status' as const],
        spec: { kind: 'http' as const, target: { service: 'web', port: 3000 }, method: 'GET' as const, path: `/orders/${id}`, timeoutMs: 5_000, headers: { Authorization: `Bearer ${TOKEN}` }, body: `{"card":"${TOKEN}"}` },
    },
    entryPoint: `GET /orders/:id`,
    ...over,
});

const plan = (over: Partial<AgentPlan> = {}): AgentPlan => ({ probes: [], tests: [], claims: [], rejected: [], cannotProve: [], explored: 0, ...over });

describe('planReportOf', () => {
    it('lists each planned probe with its route, entry point, via and expected status', () => {
        const r = planReportOf(
            plan({
                plannerVersion: 'v9',
                rounds: 3,
                explored: 2,
                probes: [httpProbe('a', { via: 'GET /orders', assertions: { kind: 'http', status: 404 } }) as any],
            }),
        );
        expect(r).toMatchObject({ plannerVersion: 'v9', rounds: 3, explored: 2 });
        expect(r.probes).toEqual([{ id: 'a', entryPoint: 'GET /orders/:id', via: 'GET /orders', kind: 'http', request: 'GET /orders/a', givenCount: 0, assertionStatus: 404 }]);
    });

    it("lists each planned probe's given requests by method and path, never their headers or bodies", () => {
        const given = [
            { method: 'POST', path: '/products', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: `{"secret":"${TOKEN}"}`, capture: { id: '$.id' } },
            { method: 'POST', path: '/carts/{{id}}/items', body: '{"qty":1}' },
        ];
        const r = planReportOf(plan({ probes: [httpProbe('a', { given }) as any] }));
        expect(r.probes[0]).toMatchObject({ givenCount: 2, given: ['POST /products', 'POST /carts/{{id}}/items'] });
        const text = JSON.stringify(r);
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain('Authorization');
        expect(text).not.toContain('qty');
        expect(text).not.toContain('application/json');
    });

    it('names a probe of another kind by its kind, with no request', () => {
        const sql = { probe: { id: 's', purpose: 'p', expected: 'x', compare: ['rows'], spec: { kind: 'sql', target: { service: 'db', port: 5432 }, query: 'select 1', timeoutMs: 1000 } }, entryPoint: 'GET /x' };
        const r = planReportOf(plan({ probes: [sql as any] }));
        expect(r.probes[0]).toMatchObject({ kind: 'sql', givenCount: 0 });
        expect(r.probes[0]).not.toHaveProperty('request');
        expect(JSON.stringify(r)).not.toContain('select 1');
    });

    it('carries what the planner could not prove, what the checks refused (capped) and the recon doubts', () => {
        const rejected = Array.from({ length: 25 }, (_, i) => ({ reason: `probes.${i}: Invalid input` }));
        const r = planReportOf(plan({ cannotProve: ['GET /a: needs a paid plan'], rejected, recon: { probes: 3, doubts: 1, revised: true } }));
        expect(r.cannotProve).toEqual(['GET /a: needs a paid plan']);
        expect(r.rejected).toHaveLength(10);
        expect(r.recon).toEqual({ probes: 3, doubts: 1, revised: true });
    });

    it('keeps each exploration command with its exit code and the step of its evidence, never its output', () => {
        const r = planReportOf(plan({ exploration: [{ index: 0, stepId: 's', command: `cat .env ${TOKEN}`, exitCode: 1, failed: true }, { index: 1, stepId: 't', command: 'ls', error: 'timeout', failed: true }] }), []);
        expect(r.exploration[0]).toMatchObject({ index: 0, exitCode: 1, stepId: 's' });
        expect(r.exploration[0]).not.toHaveProperty('output');
        expect(r.exploration[0].command).not.toContain(TOKEN);
        expect(r.exploration[1]).toMatchObject({ index: 1, error: 'timeout', stepId: 't' });
    });
    it('stays under the size budget however much the plan holds, saying how many probes it left out', () => {
        const given = [0, 1, 2].map((i) => ({ method: 'POST', path: `/${'p'.repeat(150)}${i}` }));
        const probes = Array.from({ length: 30 }, (_, i) => httpProbe(`probe-${i}`, { given, via: 'v'.repeat(190), assertions: { kind: 'http', status: 200 } }) as any);
        const exploration = Array.from({ length: 10 }, (_, i) => ({ index: i, stepId: `s${i}`, command: 'c'.repeat(300), exitCode: 0, failed: false }));
        const r = planReportOf(plan({ probes, exploration, cannotProve: Array.from({ length: 10 }, () => 'z'.repeat(300)) }));
        expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(PLAN_REPORT_MAX_BYTES);
        expect(r.probes.length + (r.probesOmitted ?? 0)).toBe(30);
    });

    it('keeps the whole reason of a cannotProve line up to the contract cap (500), so the why is not cut off', () => {
        const line = `src/widgets/panel.vue: ${'the page ships inside an app this environment does not serve, '.repeat(5)}`.slice(0, 400);
        const r = planReportOf(plan({ cannotProve: [line] }));
        expect(r.cannotProve).toEqual([line]);
    });

    it('near the cap it cuts the cannotProve lines before it drops any probe', () => {
        const probes = Array.from({ length: 30 }, (_, i) => httpProbe(`p${i}-${'i'.repeat(70)}`) as any);
        const cannotProve = Array.from({ length: 20 }, (_, i) => `GET /shop/orders/${i}: ${'x'.repeat(190)}`);
        const r = planReportOf(plan({ probes, cannotProve }));
        expect(Buffer.byteLength(JSON.stringify(r), 'utf8')).toBeLessThanOrEqual(PLAN_REPORT_MAX_BYTES);
        expect(r.probes).toHaveLength(30);
        expect(r.probesOmitted).toBeUndefined();
        expect(r.cannotProve.length).toBeLessThan(10);
    });

    it('near the cap it leaves out the further files of a probe before it drops any probe', () => {
        const alsoVia = Array.from({ length: 20 }, (_, i) => `src/${'x'.repeat(180)}${i}.ts`);
        const r = planReportOf(plan({ probes: Array.from({ length: 6 }, (_, i) => httpProbe(`p${i}`, { via: 'src/a.ts', alsoVia }) as any) }));
        expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(PLAN_REPORT_MAX_BYTES);
        expect(r.probes).toHaveLength(6);
        expect(r.probesOmitted).toBeUndefined();
        const left = r.probes.map((p) => p.alsoVia?.length ?? 0);
        expect(Math.min(...left)).toBeGreaterThan(0);
        expect(Math.max(...left) - Math.min(...left)).toBeLessThanOrEqual(1);
        expect(planReportOf(plan({ probes: [httpProbe('a', { via: 'src/a.ts', alsoVia }) as any] })).probes[0].alsoVia).toHaveLength(20);
    });

    it('keeps the candidates the planner was shown, cut to 8 per file, and drops them before any probe when over budget', () => {
        const list = Array.from({ length: 12 }, (_, k) => ({ route: `GET /r${k}`, calls: 'no' as const }));
        const r = planReportOf(plan({ probes: [httpProbe('a') as any], candidates: { 'src/a.ts': [{ route: 'POST /order', calls: 'yes' }, ...list] } }));
        expect(r.candidates?.['src/a.ts']).toHaveLength(8);
        expect(r.candidates?.['src/a.ts'][0]).toEqual({ route: 'POST /order', calls: 'yes' });
        const big = Object.fromEntries(Array.from({ length: 10 }, (_, f) => [`src/${f}.ts`, Array.from({ length: 8 }, (_, k) => ({ route: `GET /${'x'.repeat(150)}${k}`, calls: 'no' as const }))]));
        const fat = planReportOf(plan({ probes: [httpProbe('a') as any, httpProbe('b') as any], candidates: big }));
        expect(Buffer.byteLength(JSON.stringify(fat))).toBeLessThanOrEqual(PLAN_REPORT_MAX_BYTES);
        expect(fat.candidates).toBeUndefined();
        expect(fat.probes).toHaveLength(2);
    });
});

describe('the plan block keeps the intent sentence', () => {
    it('carries it, redacted like every planner text, and omits it when there is none', () => {
        expect(planReportOf(plan({ changeIntent: `changes login copy ${TOKEN}` })).changeIntent).not.toContain(TOKEN);
        expect(planReportOf(plan({ changeIntent: 'changes login copy' })).changeIntent).toBe('changes login copy');
        expect('changeIntent' in planReportOf(plan())).toBe(false);
    });
});
