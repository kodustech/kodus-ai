// The runner drives the loop through LLM.run, which resolves the model via
// resolveModelConfig: mock it to inject a scripted model (no key, no network).
jest.mock('@libs/llm/model-invocation', () => ({ resolveModelConfig: jest.fn() }));

import { BadGatewayException, ConflictException, ForbiddenException, HttpException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { MockLanguageModelV3 } from 'ai/test';

import { AiSdkAgentRunner } from '@libs/agent-harness/infrastructure/ai-sdk/ai-sdk-agent-runner';
import { resolveModelConfig } from '@libs/llm/model-invocation';

import { SUBMIT_PLAN_TOOL } from '@libs/runtime/planner/test-planner.agent';
import { RuntimeTestPlannerUseCase, TEST_PLANNER_TASK } from '../application/use-cases/test-planner.use-case';
import type { RuntimeGitPort } from '../domain/ports';
import { signRunToken, signSetupToken } from '../domain/run-token';
import { BASE_SHA, clock, config, InMemoryLlmUsage, NOW, ORG, REPO, run, SECRET, SHA, storeWith, TEAM } from './fixtures';

// Kody plans a Run's probes, product side (ADR-069): the Run token, the Run it
// names, the base commit read through the Git integration, and the budget.

const BUDGET = { perRun: 500_000, perPullRequest: 1_000_000, perOrgPerDay: 5_000_000 };
const FILES: Record<string, string> = {
    'pkg/api/api.go': 'r.Get("/api/health", hs.apiHealthHandler)\n',
    'pkg/api/health.go': 'func (hs *HTTPServer) apiHealthHandler() {}\n',
};

const tokenFor = (r: ReturnType<typeof run>, patch: Record<string, unknown> = {}) =>
    `Bearer ${signRunToken(
        { runId: r.runId, attempt: r.attempt, organizationId: r.organizationId, teamId: r.teamId, repositoryId: r.repositoryId, prNumber: r.prNumber, exp: NOW.getTime() / 1000 + 3_600, ...patch } as any,
        SECRET,
    )}`;

const body = (runId: string) => ({
    runId,
    round: 0,
    entryPoints: [{ id: 'unmapped:pkg/api/health.go', kind: 'unmapped' }],
    changedPaths: ['pkg/api/health.go'],
    diff: '--- pkg/api/health.go\n+x',
    targets: [{ service: 'grafana', port: 3000, kind: 'http' }],
    execLeft: 5,
    observations: [],
});

const probe = {
    entryPoint: 'GET /api/health',
    via: 'pkg/api/health.go',
    probe: {
        id: 'health',
        purpose: 'health answers',
        expected: '200',
        compare: ['status'],
        spec: { kind: 'http', target: { service: 'grafana', port: 3000 }, method: 'GET', path: '/api/health', timeoutMs: 30_000 },
    },
};

function scripted(turns: Array<{ tool: string; input: unknown } | 'throw' | { throwStatus: number; body?: string }>) {
    let i = 0;
    const model = new MockLanguageModelV3({
        doGenerate: (async () => {
            const t = turns[Math.min(i++, turns.length - 1)];
            if (t === 'throw') throw new Error('provider down');
            if ('throwStatus' in t) throw Object.assign(new Error('provider refused'), { statusCode: t.throwStatus, ...(t.body ? { responseBody: t.body } : {}) });
            return {
                content: [{ type: 'tool-call', toolCallId: `c${i}`, toolName: t.tool, input: JSON.stringify(t.input) }],
                finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                usage: { inputTokens: { total: 1_000, noCache: 1_000, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 50, text: 50, reasoning: 0 } },
                warnings: [],
            };
        }) as any,
    });
    (resolveModelConfig as jest.Mock).mockReturnValue({ model, callOptions: {}, providerOptions: {}, modelName: 'mock', usageIdentity: {} });
}

async function make(r = run({ state: 'testing' }), usage = new InMemoryLlmUsage(), budget = BUDGET) {
    const calls: string[] = [];
    const git: Pick<RuntimeGitPort, 'readFileAtCommit' | 'listFilesAtCommit'> = {
        listFilesAtCommit: async (i) => {
            calls.push(`list@${i.sha.slice(0, 1)}`);
            return Object.keys(FILES);
        },
        readFileAtCommit: async (i) => {
            calls.push(`read ${i.path}@${i.sha.slice(0, 1)}`);
            return FILES[i.path] ?? null;
        },
    };
    const runners = { forOrganization: async () => ({ runner: new AiSdkAgentRunner(undefined), model: 'mock-model' }) };
    const uc = new RuntimeTestPlannerUseCase(config({ llmBudget: budget }), clock, await storeWith(r), usage, git as RuntimeGitPort, runners);
    return { uc, usage, calls, r };
}

describe('POST /internal/runtime/plan', () => {
    it('plans on the base commit, reads changed files at the head, and counts the round on the Run budget', async () => {
        scripted([
            { tool: 'search_code', input: { text: 'apiHealthHandler' } },
            { tool: 'read_file', input: { path: 'pkg/api/health.go', at: 'head' } },
            { tool: SUBMIT_PLAN_TOOL, input: { probes: [probe] } },
        ]);
        const t = await make();
        const out = await t.uc.execute({ authorization: tokenFor(t.r), body: body(t.r.runId) });
        expect(out).toMatchObject({ status: 'planned', usage: { inputTokens: 3_000, outputTokens: 150 } });
        expect(t.calls).toContain(`read pkg/api/api.go@${BASE_SHA[0]}`);
        expect(t.calls).toContain(`read pkg/api/health.go@${SHA[0]}`);
        expect(t.usage.rows).toEqual([
            expect.objectContaining({ runId: t.r.runId, organizationId: ORG, repositoryId: REPO, prNumber: 7, task: TEST_PLANNER_TASK, inputTokens: 3_000, outputTokens: 150, pending: false }),
        ]);
    });

    it('plans nothing, with no model call and no tokens, when the diff has no entry point (a recipe or lockfile only)', async () => {
        scripted(['throw']);
        const t = await make();
        const out = await t.uc.execute({ authorization: tokenFor(t.r), body: { ...body(t.r.runId), entryPoints: [], changedPaths: ['.kodus/compose.yaml'] } });
        expect(out).toEqual({ status: 'planned', plan: { probes: [], tests: [], claims: [], cannotProve: [] }, rejected: [], usage: { inputTokens: 0, outputTokens: 0 }, steps: 0 });
        expect(t.usage.rows).toEqual([]);
        expect(t.calls).toEqual([]);
    });

    it('plans a dependency bump with no model call: the manifest in cannotProve, no tokens', async () => {
        scripted(['throw']);
        const t = await make();
        const out = await t.uc.execute({
            authorization: tokenFor(t.r),
            body: {
                ...body(t.r.runId),
                entryPoints: [{ id: 'unmapped:go.mod', kind: 'unmapped' }, { id: 'dependency_surface:go.sum', kind: 'dependency_surface' }],
                changedPaths: ['go.mod', 'go.sum'],
                diff: '--- go.mod\n@@ -5 +5 @@\n-\tgithub.com/Masterminds/semver/v3 v3.3.1\n+\tgithub.com/Masterminds/semver/v3 v3.4.0',
            },
        });
        expect(out).toMatchObject({ status: 'planned', plan: { probes: [], cannotProve: [expect.stringMatching(/^go\.mod: only dependency versions change/)] }, usage: { inputTokens: 0, outputTokens: 0 }, steps: 0 });
        expect(t.usage.rows).toEqual([]);
        expect(t.calls).toEqual([]);
    });

    it('takes only a Run token for a live Run of its own', async () => {
        scripted([{ tool: SUBMIT_PLAN_TOOL, input: { probes: [probe] } }]);
        const t = await make();
        await expect(t.uc.execute({ authorization: undefined, body: body(t.r.runId) })).rejects.toBeInstanceOf(UnauthorizedException);
        const setup = `Bearer ${signSetupToken({ setupKey: 'k', environmentId: 'env-1', organizationId: ORG, teamId: TEAM, repositoryId: REPO, exp: NOW.getTime() / 1000 + 3_600 } as any, SECRET)}`;
        await expect(t.uc.execute({ authorization: setup, body: body(t.r.runId) })).rejects.toBeInstanceOf(UnauthorizedException);
        await expect(t.uc.execute({ authorization: tokenFor(t.r, { attempt: 2 }), body: body(t.r.runId) })).rejects.toBeInstanceOf(ForbiddenException);
        const done = await make(run({ state: 'regression' }));
        await expect(done.uc.execute({ authorization: tokenFor(done.r), body: body(done.r.runId) })).rejects.toBeInstanceOf(ConflictException);
    });

    it('answers 429 when the Run budget cannot pay for a round', async () => {
        scripted([{ tool: SUBMIT_PLAN_TOOL, input: { probes: [probe] } }]);
        const usage = new InMemoryLlmUsage();
        const r = run({ state: 'testing' });
        await usage.record({ runId: r.runId, organizationId: ORG, repositoryId: REPO, prNumber: 7, task: 'runtime.plan', inputTokens: 495_000, outputTokens: 0, at: NOW });
        const t = await make(r, usage);
        const err = await t.uc.execute({ authorization: tokenFor(r), body: body(r.runId) }).catch((e) => e);
        expect(err).toBeInstanceOf(HttpException);
        expect(err.getStatus()).toBe(429);
        expect(err.getResponse()).toMatchObject({ code: 'llm_budget_exceeded' });
    });

    it("a fork Run's planning rounds count on the org's fork share and stop there, while the org's own Runs keep the rest of the day", async () => {
        // BUDGET: 5_000_000 a day for the org, so a quarter (1_250_000) for every fork Run of the org together.
        scripted([{ tool: SUBMIT_PLAN_TOOL, input: { probes: [probe] } }]);
        const counted = await make();
        await expect(counted.uc.execute({ authorization: tokenFor(counted.r, { fork: true }), body: body(counted.r.runId) })).resolves.toMatchObject({ status: 'planned' });
        expect(counted.usage.rows).toEqual([expect.objectContaining({ runId: counted.r.runId, task: TEST_PLANNER_TASK, fork: true, pending: false })]);

        const usage = new InMemoryLlmUsage();
        await usage.record({ runId: 'fork-1', organizationId: ORG, repositoryId: REPO, prNumber: 1, task: 'runtime.plan', inputTokens: 1_250_000, outputTokens: 0, at: NOW, fork: true });
        const fork = await make(run({ state: 'testing' }), usage);
        const err = await fork.uc.execute({ authorization: tokenFor(fork.r, { fork: true }), body: body(fork.r.runId) }).catch((e) => e);
        expect(err).toBeInstanceOf(HttpException);
        expect(err.getStatus()).toBe(429);
        expect(err.getResponse()).toMatchObject({ code: 'llm_budget_exceeded', scope: 'fork_day', limit: 1_250_000 });
        expect(usage.rows.filter((row) => row.runId === fork.r.runId)).toEqual([]);

        const member = await make(run({ state: 'testing' }), usage);
        await expect(member.uc.execute({ authorization: tokenFor(member.r), body: body(member.r.runId) })).resolves.toMatchObject({ status: 'planned' });
        expect(usage.rows.find((row) => row.runId === member.r.runId)).not.toHaveProperty('fork');
    });

    it('answers 502 when the model fails before any submission, and keeps the reservation counted', async () => {
        scripted(['throw']);
        const t = await make();
        await expect(t.uc.execute({ authorization: tokenFor(t.r), body: body(t.r.runId) })).rejects.toBeInstanceOf(BadGatewayException);
        expect(t.usage.rows.every((row) => !row.pending)).toBe(true);
        expect(t.usage.rows.reduce((n, row) => n + row.inputTokens + row.outputTokens, 0)).toBeGreaterThan(0);
    });

    it.each([429, 503, 529])('answers a retryable 503 llm_overloaded when the provider answers %i, not the generic 502', async (status) => {
        scripted([{ throwStatus: status }]);
        const t = await make();
        const err = await t.uc.execute({ authorization: tokenFor(t.r), body: body(t.r.runId) }).catch((e) => e);
        expect(err).toBeInstanceOf(ServiceUnavailableException);
        expect(err.getStatus()).toBe(503);
        expect(err.getResponse()).toMatchObject({ statusCode: 503, code: 'llm_overloaded' });
        expect(t.usage.rows.every((row) => !row.pending)).toBe(true);
    });

    it('answers a non-retryable 429 llm_quota_exhausted with the reset time when the provider says its usage limit is reached', async () => {
        const resetsAtSeconds = Math.floor(NOW.getTime() / 1000) + 164_000;
        const provider = JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'plus', resets_at: resetsAtSeconds, limit_window_minutes: 10_080, resets_in_seconds: 164_000 } });
        scripted([{ throwStatus: 429, body: provider }]);
        const t = await make();
        const err = await t.uc.execute({ authorization: tokenFor(t.r), body: body(t.r.runId) }).catch((e) => e);
        expect(err).toBeInstanceOf(HttpException);
        expect(err.getStatus()).toBe(429);
        expect(err.getResponse()).toEqual({ statusCode: 429, code: 'llm_quota_exhausted', message: "The organization's model provider has run out of quota", resetsAt: new Date(resetsAtSeconds * 1000).toISOString() });
        expect(JSON.stringify(err.getResponse())).not.toContain('plus');
        expect(t.usage.rows.every((row) => !row.pending)).toBe(true);
    });

    it('keeps a short 429 rate limit on the retryable 503 path', async () => {
        scripted([{ throwStatus: 429, body: JSON.stringify({ error: { type: 'rate_limit_error', message: 'Slow down' } }) }]);
        const t = await make();
        const err = await t.uc.execute({ authorization: tokenFor(t.r), body: body(t.r.runId) }).catch((e) => e);
        expect(err.getResponse()).toMatchObject({ statusCode: 503, code: 'llm_overloaded' });
    });

    it.each([400, 401, 500])('keeps the generic 502 when the provider answers %i', async (status) => {
        scripted([{ throwStatus: status }]);
        const t = await make();
        const err = await t.uc.execute({ authorization: tokenFor(t.r), body: body(t.r.runId) }).catch((e) => e);
        expect(err).toBeInstanceOf(BadGatewayException);
    });

    it('later rounds of the Run never read again what round 0 read, and each round logs its new reads', async () => {
        const TS: Record<string, string> = {
            'src/orders/orders.service.ts': 'export function total() {\n  return 1;\n}\n',
            'src/orders/orders.controller.ts': "import { total } from './orders.service';\n@Controller('orders')\nexport class OrdersController {\n  @Get(':id')\n  one() { return total(); }\n}\n",
        };
        const t = await make();
        const calls: string[] = [];
        const git: Pick<RuntimeGitPort, 'readFileAtCommit' | 'listFilesAtCommit'> = {
            listFilesAtCommit: async (i) => (calls.push(`list@${i.sha}`), Object.keys(TS)),
            readFileAtCommit: async (i) => (calls.push(`read ${i.path}@${i.sha}`), TS[i.path] ?? null),
        };
        (t.uc as any).git = git;
        const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
        (t.uc as any).logger = logger;
        const tsBody = (round: number) => ({
            ...body(t.r.runId),
            round,
            entryPoints: [{ id: 'unmapped:src/orders/orders.service.ts', kind: 'unmapped' }],
            changedPaths: ['src/orders/orders.service.ts'],
            diff: '--- src/orders/orders.service.ts\n@@ -2 +2 @@\n-  return 0;\n+  return 1;',
        });
        const finderCalls = () => calls.filter((c) => !c.startsWith('read .kodus/runtime-notes.md'));
        const rounds: number[] = [];
        for (const round of [0, 1, 2]) {
            scripted([{ tool: SUBMIT_PLAN_TOOL, input: { cannotProve: ['src/orders/orders.service.ts: none'] } }]);
            const before = finderCalls().length;
            await t.uc.execute({ authorization: tokenFor(t.r), body: tsBody(round) });
            rounds.push(finderCalls().length - before);
        }
        expect(rounds[0]).toBeGreaterThan(0);
        expect(rounds.slice(1)).toEqual([0, 0]);
        const finderLogs = logger.log.mock.calls.filter(([m]) => m.message === 'Runtime test planner entry finder');
        expect(finderLogs.map(([m]) => [m.metadata.round, m.metadata.stopped, m.metadata.capHit])).toEqual([
            [0, 'routes', false],
            [1, 'routes', false],
            [2, 'routes', false],
        ]);
        expect(finderLogs[0][0].metadata).toMatchObject({ runId: t.r.runId, organizationId: ORG, reads: 1 });
        expect(finderLogs.slice(1).map(([m]) => m.metadata.reads)).toEqual([0, 0]);
        // The last round a plan may have drops the Run's texts.
        expect((t.uc as any).fileTexts.size).toBe(0);
    });

    it("a round that throws is left to the API's exception filter: the 502 carries the Run's ids, the round and its error, and the use case logs nothing", async () => {
        const t = await make();
        const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
        (t.uc as any).logger = logger;
        const boom = new Error('runner exploded');
        (t.uc as any).runners = { forOrganization: async () => ({ runner: { run: async () => Promise.reject(boom) }, model: 'mock-model' }) };
        const err = await t.uc.execute({ authorization: tokenFor(t.r), body: body(t.r.runId) }).catch((e) => e);
        expect(err).toBeInstanceOf(BadGatewayException);
        expect(err).toMatchObject({ runId: t.r.runId, organizationId: t.r.organizationId, round: 0, cause: boom });
        expect(logger.error).not.toHaveBeenCalled();
        // A failed round keeps none of the Run's texts.
        expect((t.uc as any).fileTexts.size).toBe(0);
    });
});
