#!/usr/bin/env node
// Live mode of runtime-test-planner: the live planner (one conversation with
// commands, rehearsals and browser on the running base) on kodus-ai cases
// whose two sides really boot on this machine, then the Run's replay and gate
// on both sides. It answers what run.js cannot (run.js drives the rounds
// planner on recorded machine answers): does a planner change sign in, send
// probes, catch the known bug and keep quiet on the clean change, at what
// tokens and steps, and did the mechanisms the change touches act at all.
//
// Production code runs unchanged: RuntimeAgent.plan (its liveBase), the
// worker's WorkerRunPlanClient and the product's model-turn gateway (as
// run.js, planner-host.ts), plan-recon's rehearsals, replay.ts replayProbe and
// the gate. The eval supplies the repository (git, live/cases.json), the two
// machines (live/local-env.js: docker compose here, not the cell) and the
// org's model route.
//
// Planners: `--planners=<name>@<sha>,...` plans each case with the planner
// code of each commit. Each gets a checkout under <work>/planners/<name> with
// this eval directory and evals/shared copied over it, and plans in a child
// process run from that checkout (--plan-child), against the stacks this
// process booted. The replay and the gate always run here, on this checkout's
// code, so every planner is judged the same way. Without --planners the
// planner is this checkout's (`current`).
//
//   KODUS_LITELLM_API_KEY=op://LiteLLM/dev/password op run -- node evals/runtime-test-planner/live.js --stage=<name> --planners=main@<sha>,room-to-fix@<sha>,capture-path@<sha>
//        [--groups=blind,full] [--cases=a,b] [--repo=<kodus-ai clone>] [--work=/tmp/kodus-live] [--output=<result.json>] [--keep]
//   node evals/runtime-test-planner/live.js --plan-from=live/plans.json   (no model: a fixed plan per case)
//
// Exit: 0 measured, 2 did not measure (evals/README.md).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { AsyncLocalStorage } = require('async_hooks');

const ROOT = path.join(__dirname, '..', '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? true] : [a, true];
}));
const CHILD = args['plan-child'] ? JSON.parse(fs.readFileSync(args['plan-child'], 'utf8')) : undefined;
const LIVE = require('./live/cases.json');
// Production's planner model (KODUS_TRIAL_MODEL, DeepSeek V4.1 Flash), through Kodus's LiteLLM gateway, where evals call models.
const MODEL = CHILD?.model ?? (args.model || 'deepseek-v4.1-flash@litellm');
const PLAN_FROM = CHILD ? CHILD.planFrom : args['plan-from'] ? path.resolve(__dirname, args['plan-from']) : undefined;
const SCRIPTED = PLAN_FROM ? JSON.parse(fs.readFileSync(PLAN_FROM, 'utf8')) : undefined;
const wanted = args.cases ? String(args.cases).split(',') : undefined;
const CASES = LIVE.cases.filter((c) => !wanted || wanted.includes(c.id));
const REPO = path.resolve(CHILD?.repo ?? args.repo ?? ROOT);
const WORK = path.resolve(args.work || '/tmp/kodus-live');
const REPEATS = Math.max(1, Number(args.repeats ?? 1));
/** `blind`: each case on its own notes variant (cases.json `notes`); `full`: every case on the notes unchanged. */
const GROUPS = String(args.groups ?? 'blind').split(',');

require('./environment').prepareEnvironment({ root: ROOT, loadEnv: CHILD ? CHILD.loadEnv : args['load-env'] === true });
if (!process.env.API_CRYPTO_KEY) process.env.API_CRYPTO_KEY = crypto.randomBytes(32).toString('hex');
process.env.API_LOG_LEVEL = process.env.EVAL_LOG_LEVEL || 'warn';

const { orgRouteOrExit, evalPermissionService, EVAL_ORG } = require('../shared/model-route');
const { TIER0 } = require('../shared/tier0-models');
const { countTokens, tokensUsed } = require('../shared/eval-kit');
const { gitSource, codeManagementOver } = require('./sources');
const { LocalComposeEnv, PINNED_IMAGE_ID, runCommand, useRouteShape } = require('./live/local-env');
const { headOf, checkout, bootSide, downSide } = require('./live/stacks');
const { notesVariant, NOTES_PATH, VARIANTS } = require('./live/notes');
const { outcome, summarize } = require('./live/scoring');
const { STAGES, plannersFor, repeatsOf, decideStage, outsideCause } = require('./live/stages');
const stub = require('./live/stub-model');
const mech = require('./live/mechanisms');

const engine = (p) => require(path.join(ROOT, p));
const { createPlannerClient, MemoryReceipts } = require('./planner-host.ts');
const { SealedSecretOpener } = engine('apps/runtime/src/worker/secrets/sealed-tokens.ts');
const { HmacCanaryVault, canaryKeyFrom } = engine('libs/runtime/canary/index.ts');
const { AiSdkAgentRunner } = engine('libs/agent-harness/infrastructure/ai-sdk/ai-sdk-agent-runner.ts');
const { ByokRuntimeModelTurnProvider } = engine('libs/runtime/api/infrastructure/byok-model-turn.provider.ts');
const { RuntimeLlmGatewayUseCase } = engine('libs/runtime/api/application/use-cases/llm-gateway.use-case.ts');
const { ByokRuntimeAgentRunnerFactory, ByokRuntimeLlmProvider, permissionSlotResolver } = engine('libs/runtime/api/infrastructure/byok-runtime-llm.provider.ts');
const { CodeManagementRuntimeGitAdapter } = engine('libs/runtime/api/infrastructure/code-management-git.adapter.ts');
const { loadRuntimeApiConfig } = engine('libs/runtime/api/infrastructure/runtime-api.config.ts');
const { signRunToken } = engine('libs/runtime/api/domain/run-token.ts');
const { diffForRun } = engine('libs/runtime/api/application/run-request-builder.service.ts');
const { InMemoryRunProjectionStore } = engine('libs/runtime/run/testing/in-memory-run-projection.store.ts');
const { extractEntryPoints } = engine('libs/runtime/entry-points/extract.ts');
const { routeShapeOf } = engine('libs/runtime/entry-points/coverage.ts');
const { parseRecipe } = engine('libs/runtime/protocol/recipe.ts');
const { RuntimeAgent } = engine('apps/runtime/src/worker/agent/runtime-agent.ts');
const { replayProbe } = engine('apps/runtime/src/worker/run/replay.ts');
useRouteShape(routeShapeOf);

/** The Run's own limit: production hands the planner this deadline and the Run's signal (agentPlanInput). */
const { RUN_TIMEOUT_MS } = engine('apps/runtime/src/worker/run/run-orchestrator.ts');
/** Past the deadline, the child that did not stop is killed: the run is a planner failure. */
const CHILD_GRACE_MS = 3 * 60_000;

const SEAL_KEY = crypto.randomBytes(32);
const CONFIG = loadRuntimeApiConfig({ API_RUNTIME_RUN_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'), API_RUNTIME_SECRET_SEAL_KEY: SEAL_KEY.toString('hex') });
const clock = () => new Date();
const log = (line) => console.log(`  ${line}`);

/** The Run's LLM budget, in memory (run.js MemoryBudget: the Mongo store's reserve/settle contract). */
class MemoryBudget {
    rows = [];
    seq = 0;
    sum = (rows) => rows.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0);
    async reserve({ usage, orgDayStart, decide }) {
        const tokens = decide({
            run: this.sum(this.rows.filter((r) => r.runId === usage.runId)),
            pullRequest: this.sum(this.rows.filter((r) => r.organizationId === usage.organizationId && r.repositoryId === usage.repositoryId && r.prNumber === usage.prNumber)),
            orgToday: this.sum(this.rows.filter((r) => r.organizationId === usage.organizationId && r.at >= orgDayStart)),
        });
        if (tokens === null) return null;
        const id = `res-${++this.seq}`;
        this.rows.push({ ...usage, inputTokens: tokens, outputTokens: 0, id, pending: true });
        return { reservationId: id, tokens };
    }
    async settle(id, actual) {
        const row = this.rows.find((r) => r.id === id);
        if (row) Object.assign(row, actual, { pending: false });
    }
    async cancel(id) {
        this.rows = this.rows.filter((r) => r.id !== id);
    }
}

// The planner's tool calls and runs, noted by wrapping the production runner (run.js traced): never replaced.
const traceScope = new AsyncLocalStorage();
global.__EVAL_CASE_ALS = global.__EVAL_CASE_ALS || new AsyncLocalStorage();
const runAgent = AiSdkAgentRunner.prototype.run;
AiSdkAgentRunner.prototype.run = async function (spec, input, ctx) {
    const trace = traceScope.getStore();
    for (const tool of spec.tools.list()) {
        const execute = tool.execute;
        tool.execute = async (...a) => {
            const out = await execute.apply(tool, a);
            if (trace) {
                trace.tools.push({ name: tool.name, error: !!out?.isError });
                mech.onToolCall(trace.counters, a[0], out);
            }
            return out;
        };
    }
    const result = await runAgent.call(this, spec, input, ctx);
    if (trace) mech.onRunnerResult(trace.counters, spec, result);
    return result;
};

function modelDeps() {
    const route = orgRouteOrExit(MODEL);
    countTokens();
    const slots = permissionSlotResolver(evalPermissionService(route.storedConfig));
    const factory = new ByokRuntimeAgentRunnerFactory(slots);
    return {
        projections: new InMemoryRunProjectionStore(),
        budget: new MemoryBudget(),
        provider: new ByokRuntimeLlmProvider(slots),
        modelTurnProvider: new ByokRuntimeModelTurnProvider(slots),
        secrets: new SealedSecretOpener(SEAL_KEY),
        canaries: new HmacCanaryVault(canaryKeyFrom(SEAL_KEY)),
        runners: { forOrganization: (orgTeam) => factory.forOrganization(orgTeam) },
    };
}

/** As modelDeps, with the model turns of live/stub-model.js and no model route or key. */
function stubDeps(script) {
    const refuse = () => {
        throw new Error('the stub check never calls this model');
    };
    return {
        projections: new InMemoryRunProjectionStore(),
        budget: new MemoryBudget(),
        provider: { complete: refuse },
        modelTurnProvider: new stub.ScriptedModelTurns(script),
        secrets: new SealedSecretOpener(SEAL_KEY),
        canaries: new HmacCanaryVault(canaryKeyFrom(SEAL_KEY)),
        runners: { forOrganization: refuse },
    };
}

/**
 * The plan of one run, in the child (--plan-child): production's live planner
 * on the base side, or the case's fixed plan. Never throws: a planner that
 * fails answers `failed`, which scores as a miss.
 */
async function planOn(env, job, deps) {
    const runId = crypto.randomUUID();
    const orgTeam = { organizationId: EVAL_ORG.organizationId, teamId: EVAL_ORG.teamId };
    const repositoryId = `eval-live-${job.caseId}`;
    const repositoryName = 'eval/kodus-ai';
    const prNumber = 1;
    const shas = { base: job.baseSha, head: job.headSha, baseRef: job.baseSha, headRef: job.headSha };
    const source = gitSource(REPO, job.baseSha, job.headSha);
    const git = new CodeManagementRuntimeGitAdapter(codeManagementOver(source, shas));
    const diff = diffForRun(await git.getPullRequestDiff({ ...orgTeam, repositoryId, repositoryName, prNumber, headSha: shas.head })).diff;
    const entryPoints = extractEntryPoints(diff.map((d) => ({ path: d.path, patch: d.patch, content: d.content }))).filter((e) => e.kind !== 'dependency_surface');
    const trace = { tools: [], answers: [], counters: mech.newCounters() };
    const base = { runId, entryPoints: entryPoints.length, diffChars: diff.reduce((n, d) => n + (d.patch ?? '').length, 0), trace };
    if (SCRIPTED && !job.stub) {
        const plan = SCRIPTED[job.caseId];
        if (!plan) return { ...base, failed: `no fixed plan for ${job.caseId}`, use: { in: 0, out: 0 }, budgetSpent: 0, ms: 0 };
        return { ...base, plan: { probes: plan.probes, cannotProve: plan.cannotProve ?? [] }, use: { in: 0, out: 0 }, budgetSpent: 0, ms: 0 };
    }
    const now = clock();
    await deps.projections.upsert(runId, {
        runId, attempt: 1, correlationId: `eval-${runId}`, ...orgTeam, repositoryId, repositoryName, prNumber,
        headSha: shas.head, baseSha: shas.base, environmentId: 'eval-live-env', imageId: PINNED_IMAGE_ID, state: 'testing',
        requestedAt: now.toISOString(), updatedAt: now.toISOString(),
    });
    const token = signRunToken({ runId, attempt: 1, ...orgTeam, repositoryId, prNumber, maxTokens: CONFIG.llmBudget.perRun, exp: Math.floor(now.getTime() / 1000) + 7_200 }, CONFIG.runTokenSecret);
    const runToken = deps.secrets.seal(token, runId);
    const client = createPlannerClient('worker', {
        config: CONFIG, now: clock, runs: deps.projections, usage: deps.budget, git,
        runners: deps.runners, provider: deps.modelTurnProvider, receipts: new MemoryReceipts(),
        secrets: deps.secrets, canaries: deps.canaries,
        // The worker hands its client the Run's limit (runtime-worker.module.ts); the API's is the same here.
        maxTokensPerRun: CONFIG.llmBudget.perRun,
        // The worker's own log lines: the second reader's skip and failure reasons come from them.
        log: { info: (fields) => mech.onLogLine(trace.counters, fields) },
    });
    // `live`: the worker's planner works on the base machine in one conversation (runtime-agent.ts liveBase).
    const planner = {
        live: true,
        plan: async (call) => {
            const out = await client.plan(call);
            trace.answers.push({ status: out.status, steps: out.steps ?? null, ...(out.providerStatus ? { providerStatus: out.providerStatus } : {}), ...(out.status === 'no_plan' ? { reason: String(out.reason ?? '').slice(0, 200) } : {}) });
            mech.onAnswer(trace.counters, out);
            return out;
        },
    };
    const gateway = new RuntimeLlmGatewayUseCase(deps.projections, deps.budget, deps.provider, CONFIG, clock);
    const llm = {
        complete: async (r) => {
            const out = await gateway.execute({ authorization: `Bearer ${deps.secrets.open(r.runToken, r.runId)}`, body: { runId: r.runId, task: r.task, messages: r.messages } });
            return { text: out.text, usage: out.usage };
        },
    };
    const agent = new RuntimeAgent(llm, env, planner);
    const use = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, calls: 0, byTask: {} };
    const started = Date.now();
    // As agentPlanInput (run-orchestrator.ts): the Run's signal, and the deadline the planner's retries stop short of.
    // The clock starts at the plan, not at the Run's room as in production, where the boot has used part of it.
    const deadline = started + RUN_TIMEOUT_MS;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error('the Run’s 45 minutes ended')), RUN_TIMEOUT_MS);
    let plan;
    let failed;
    try {
        plan = await global.__EVAL_CASE_ALS.run(use, () =>
            traceScope.run(trace, () =>
                agent.plan({
                    signal: abort.signal, deadline,
                    runId, attempt: 1, organizationId: orgTeam.organizationId, runToken,
                    entryPoints,
                    diffSummary: diff.map((d) => `--- ${d.path}\n${d.patch}`).join('\n'),
                    files: diff.flatMap((d) => (d.content ? [{ path: d.path, content: d.content }] : [])),
                    howItRuns: { recipePath: '.kodus/workspace.runtime.yaml', recipe: job.recipeText },
                    baseClaimId: 'base',
                    targets: job.targets,
                }),
            ),
        );
        if (abort.signal.aborted) failed = 'deadline';
        else if (trace.counters.noPlan && !plan.probes.length) failed = `no_plan: ${trace.answers.find((a) => a.status === 'no_plan')?.reason ?? ''}`;
    } catch (error) {
        failed = abort.signal.aborted ? 'deadline' : `error: ${String(error?.message ?? error).slice(0, 300)}`;
    } finally {
        clearTimeout(timer);
    }
    if (plan) mech.onFinalPlan(trace.counters, plan);
    return {
        ...base,
        ...(plan ? { plan: { probes: plan.probes, cannotProve: plan.cannotProve } } : {}),
        ...(failed ? { failed } : {}),
        use, ms: Date.now() - started,
        budgetSpent: deps.budget.sum(deps.budget.rows.filter((r) => r.runId === runId)),
    };
}

/** The child: plans one run against the stacks the driver booted, and writes what it got. */
async function planChild(job) {
    // --stub-check: no machine and no model; the planner's code and this eval's wrappers run as in a paid run.
    const env = job.stub ? new stub.FakeEnv() : new LocalComposeEnv(job.stacks, { log });
    env.phase = 'plan';
    const deps = job.stub ? stubDeps(job.stub) : SCRIPTED ? {} : modelDeps();
    const out = await planOn(env, job, deps);
    fs.writeFileSync(job.out, JSON.stringify({ ...out, sent: env.sent, tokens: SCRIPTED || job.stub ? null : tokensUsed(), ...(job.stub ? { stubTurns: deps.modelTurnProvider.turns } : {}) }));
    return 0;
}

/** Runs the child of one planner; a child that dies or outlives the deadline is a planner failure. */
function runChild(planner, job) {
    const dir = path.join(WORK, 'jobs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${job.caseId}-${job.group}-${planner.name}-${job.repeat}.json`);
    job.out = `${file}.out`;
    fs.rmSync(job.out, { force: true });
    fs.writeFileSync(file, JSON.stringify(job));
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(planner.dir, 'evals', 'runtime-test-planner', 'live.js'), `--plan-child=${file}`], { cwd: planner.dir, stdio: ['ignore', 'inherit', 'inherit'], env: process.env });
        const kill = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS + CHILD_GRACE_MS);
        child.on('exit', (code, signal) => {
            clearTimeout(kill);
            if (fs.existsSync(job.out)) return resolve(JSON.parse(fs.readFileSync(job.out, 'utf8')));
            resolve({ failed: signal === 'SIGKILL' ? 'deadline (killed)' : `planner process exited ${code ?? signal}`, trace: { tools: [], answers: [], counters: mech.newCounters() }, sent: [], use: { in: 0, out: 0 }, budgetSpent: 0 });
        });
    });
}

/** Each planned probe on both sides, as the Run replays it: its gate decision. */
async function replayAll(env, runId, plan) {
    env.phase = 'replay';
    const out = [];
    for (const [index, p] of plan.probes.entries()) {
        if (p.probe.spec.kind !== 'http') {
            out.push({ entryPoint: p.entryPoint, path: '', verdict: 'not_played', reason: `${p.probe.spec.kind} probes need the cell` });
            continue;
        }
        const r = await replayProbe({
            run: { runId, attempt: 1 }, index, probe: p.probe,
            ...(p.assertions ? { assertions: p.assertions } : {}),
            ...(p.given ? { given: p.given } : {}),
            claims: { base: 'base', pr: 'pr' }, pinnedImageId: PINNED_IMAGE_ID, env,
            step: (_name, fn) => fn(),
            canaries: [],
        });
        out.push({
            entryPoint: p.entryPoint, method: p.probe.spec.method, path: p.probe.spec.path,
            verdict: r.decision.verdict, reason: r.decision.reason,
            ...(r.statusChange ? { statusChange: r.statusChange } : {}),
            ...(r.responseDiff ? { fields: r.responseDiff.fields.map((f) => f.path).slice(0, 20) } : {}),
            ...(r.unreachable ? { unreachable: r.unreachable } : {}),
        });
    }
    return out;
}

/** A checkout per planner, with this eval directory and evals/shared over it; `current` is this checkout. */
async function preparePlanners() {
    if (!args.planners) return [{ name: 'current', sha: null, dir: ROOT }];
    const out = [];
    for (const item of String(args.planners).split(',')) {
        const [name, sha] = item.split('@');
        if (!name || !sha) throw new Error(`--planners: ${item} is not <name>@<sha>`);
        if (sha === 'current') {
            out.push({ name, sha: null, dir: ROOT });
            continue;
        }
        const dir = path.join(WORK, 'planners', name);
        await checkout(REPO, dir, sha);
        for (const sub of ['evals/runtime-test-planner', 'evals/shared']) {
            fs.rmSync(path.join(dir, sub), { recursive: true, force: true });
            fs.cpSync(path.join(ROOT, sub), path.join(dir, sub), { recursive: true });
        }
        if (!fs.existsSync(path.join(dir, 'node_modules'))) fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
        // Gitignored, and loaded by every engine module (libs/ee/configs/environment/index.ts).
        const eeEnv = 'libs/ee/configs/environment/environment.ts';
        if (!fs.existsSync(path.join(dir, eeEnv))) fs.copyFileSync(path.join(ROOT, eeEnv), path.join(dir, eeEnv));
        const resolved = (await runCommand('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
        out.push({ name, sha: resolved, dir });
    }
    return out;
}

/** The base a case runs on: LIVE.baseSha, with the notes of `variant` committed on top (a local commit, never pushed). */
async function notesBase(dir, variant) {
    await checkout(REPO, dir, LIVE.baseSha);
    if (variant === 'full') return LIVE.baseSha;
    const file = path.join(dir, NOTES_PATH);
    fs.writeFileSync(file, notesVariant(fs.readFileSync(file, 'utf8'), variant));
    const git = async (...a) => {
        const r = await runCommand('git', ['-C', dir, ...a]);
        if (r.code !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr.slice(-300)}`);
        return r.stdout.trim();
    };
    await git('add', NOTES_PATH);
    await git('-c', 'user.name=eval', '-c', 'user.email=eval@localhost', 'commit', '-q', '-m', `eval notes ${variant}`);
    return git('rev-parse', 'HEAD');
}

/** Every planner and repeat of one case in one group, on one boot of its two sides. */
async function runCase(c, group, planners, repeats = REPEATS, stage = undefined) {
    const variant = group === 'full' ? 'full' : c.notes ?? 'full';
    if (!VARIANTS.includes(variant)) throw new Error(`${c.id}: unknown notes ${variant}`);
    const baseDir = path.join(WORK, 'base');
    const prDir = path.join(WORK, 'pr');
    const rows = [];
    const row = (planner, repeat, extra) => ({ ...(stage ? { stage } : {}), case: c.id, group, notes: variant, planner: planner.name, repeat, acts: c.acts, ...extra });
    let base;
    let pr;
    let baseSha;
    let headSha;
    try {
        baseSha = await notesBase(baseDir, variant);
        headSha = await headOf(REPO, prDir, baseSha, (c.patches ?? [c.patch]).map((p) => path.join(__dirname, 'live', 'patches', p)));
        base = await bootSide({ project: 'kodus-live-base', dir: baseDir, parseRecipe, log });
        pr = await bootSide({ project: 'kodus-live-pr', dir: prDir, parseRecipe, log });
    } catch (error) {
        const why = String(error?.message ?? error).slice(0, 600);
        console.error(`  ${c.id} (${group}): did not boot: ${why}`);
        for (let repeat = 1; repeat <= repeats; repeat++) for (const p of planners) rows.push(row(p, repeat, { bootFailure: why }));
        if (!args.keep) await Promise.all([base, pr].filter(Boolean).map((s) => downSide(s.stack)));
        return rows;
    }
    const env = new LocalComposeEnv({ base: base.stack, pr: pr.stack }, { log });
    try {
        // As the cell keeps it at the first ready (data.reset: snapshot): every reset comes back here.
        await Promise.all([env.snapshot('base'), env.snapshot('pr')]);
        let first = true;
        for (let repeat = 1; repeat <= repeats; repeat++) {
            for (const planner of planners) {
                const started = Date.now();
                // Each run plans on a base as the Run gets it: fresh from the snapshot.
                if (!first) await Promise.all([env.reset('base'), env.reset('pr')]);
                first = false;
                env.sent = [];
                env.phase = 'plan';
                const planned = await runChild(planner, {
                    caseId: c.id, group, repeat, repo: REPO, baseSha, headSha, model: MODEL, loadEnv: args['load-env'] === true, planFrom: PLAN_FROM,
                    stacks: env.sides, recipeText: base.recipeText, targets: base.targets,
                });
                let played = [];
                if (planned.plan) {
                    try {
                        played = await replayAll(env, planned.runId, planned.plan);
                    } catch (error) {
                        planned.replayError = String(error?.message ?? error).slice(0, 300);
                    }
                }
                const sent = [...(planned.sent ?? []), ...env.sent];
                const result = outcome(c, { failed: planned.failed, played });
                const r = row(planner, repeat, {
                    ...(planned.failed ? { failed: planned.failed } : {}),
                    ...(planned.replayError ? { replayError: planned.replayError } : {}),
                    ...((planned.trace?.answers ?? []).find((a) => a.providerStatus) ? { providerStatus: planned.trace.answers.find((a) => a.providerStatus).providerStatus } : {}),
                    model: SCRIPTED ? null : MODEL,
                    outcome: result,
                    signedIn: sent.some((s) => s.side === 'base' && s.method === 'POST' && /\/auth\/login\b/.test(s.path) && s.status >= 200 && s.status < 300),
                    entryPoints: planned.entryPoints,
                    diffChars: planned.diffChars,
                    probesPlanned: planned.plan?.probes.length ?? 0,
                    requestsSent: { rehearsal: (planned.sent ?? []).length, replay: env.sent.length },
                    counters: planned.trace?.counters,
                    tokens: { budget: planned.budgetSpent ?? 0, in: planned.use?.in ?? 0, out: planned.use?.out ?? 0 },
                    steps: (planned.trace?.answers ?? []).map((a) => a.steps),
                    toolCalls: (planned.trace?.tools ?? []).length,
                    plan: (planned.plan?.probes ?? []).map((p) => ({ entryPoint: p.entryPoint, method: p.probe.spec.method, path: p.probe.spec.path, given: (p.given ?? []).map((g) => `${g.method} ${g.path}`) })),
                    played,
                    sent: sent.map(({ body: _b, ...s }) => s),
                    ms: Date.now() - started,
                });
                log(`${c.id} (${group}) ${planner.name} #${repeat}: ${result.result}${result.why ? ` (${result.why})` : ''} verdicts=${played.map((p) => `${p.verdict}${p.verdict === 'finding' || p.verdict === 'not_reproduced' ? '' : `[${String(p.reason ?? '').slice(0, 80)}]`}`).join(',')} planned=${r.probesPlanned} sent=${r.requestsSent.rehearsal}+${r.requestsSent.replay} budget=${r.tokens.budget} ${Math.round(r.ms / 1000)} s`);
                rows.push(r);
                // In a stage, a run that failed outside the planner (a key, the network, the provider) ends the case: the
                // rest would fail the same way and spend the host's hours.
                if (stage && outsideCause(r)) {
                    console.error(`  ${c.id} (${group}): stopping the stage: ${outsideCause(r)}`);
                    return rows;
                }
            }
        }
    } finally {
        if (!args.keep) await Promise.all([downSide(base.stack), downSide(pr.stack)]);
    }
    return rows;
}

/** The planners of `names` among --planners: a stage that names one not given cannot run. */
function pick(planners, names) {
    const out = names.map((n) => planners.find((p) => p.name === n));
    const missing = names.filter((_, i) => !out[i]);
    if (missing.length) throw new Error(`--planners lacks ${missing.join(', ')} (give main@<sha>,room-to-fix@<sha>,capture-path@<sha>)`);
    return out;
}

function printReport(rows) {
    console.log('\n| case | group | planner | # | result | routes compared | planned | sent | budget | steps |');
    console.log('|---|---|---|---|---|---|---|---|---|---|');
    for (const r of rows) {
        if (r.bootFailure) console.log(`| ${r.case} | ${r.group} | ${r.planner} | ${r.repeat} | boot failure | | | | | |`);
        else console.log(`| ${r.case} | ${r.group} | ${r.planner} | ${r.repeat} | ${r.outcome.result}${r.failed ? ` (${r.failed.slice(0, 40)})` : ''} | ${r.outcome.coverage?.compared ?? 0}/${r.outcome.coverage?.changed ?? 0} | ${r.probesPlanned} | ${r.requestsSent.rehearsal}+${r.requestsSent.replay} | ${r.tokens.budget} | ${r.steps.join('/')} |`);
    }
    const groups = [...new Set(rows.map((r) => r.group))];
    const summary = Object.fromEntries(groups.map((g) => [g, summarize(rows.filter((r) => r.group === g))]));
    for (const [group, byPlanner] of Object.entries(summary)) for (const [planner, cases] of Object.entries(byPlanner)) for (const [c, x] of Object.entries(cases)) console.log(`${group} · ${planner} · ${c}: ${x.line}`);
    const mechanisms = Object.fromEntries(groups.map((g) => [g, mech.mechanismReport(rows.filter((r) => r.group === g))]));
    for (const [group, m] of Object.entries(mechanisms)) {
        for (const [planner, cases] of Object.entries(m.byPlanner)) {
            for (const [c, x] of Object.entries(cases)) {
                console.log(`runs where it acted · ${group} · ${planner} · ${c} (${x.runs} runs): stop rule ${x.stopRule} · reader asked ${x.readerAsked}, cut ${x.readerCut}, skipped ${x.readerSkipped}, answered after the stop rule ${x.readerAnsweredAfterStop} · planned ${x.planned}, no_plan ${x.noPlan} · $.json written ${x.jsonPathWritten}, refused ${x.jsonPathRefused}, left in the plan ${x.jsonPathInPlan}`);
            }
        }
        for (const [c, silent] of Object.entries(m.provesNothingAbout)) if (silent.length) console.log(`  ${group} · ${c}: the comparison proves nothing about ${silent.join('; ')}`);
    }
    return { summary, mechanisms };
}

/**
 * One tiny call on the model's route before anything boots: the key and the
 * model name answer, or the eval stops. The key is read from the environment
 * (keyEnvs) and never printed.
 */
async function modelAnswers(modelId) {
    const route = TIER0[modelId];
    if (route?.provider !== 'openai_compatible' || !route.baseURL) {
        console.log(`model check: skipped (${modelId} is not an OpenAI-compatible route)`);
        return true;
    }
    const keyEnv = route.keyEnvs.find((k) => process.env[k]);
    if (!keyEnv) {
        console.error(`not measured: none of ${route.keyEnvs.join(', ')} is set`);
        return false;
    }
    const model = route.doModel ?? modelId;
    try {
        const res = await fetch(`${route.baseURL.replace(/\/$/, '')}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env[keyEnv]}` },
            body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Answer with one word: ok' }], max_tokens: 16 }),
            signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) {
            const body = (await res.text()).slice(0, 200).replaceAll(process.env[keyEnv], '<key>');
            console.error(`not measured: the model check on ${modelId} (${model}) answered ${res.status} with ${keyEnv}: ${body}`);
            return false;
        }
        console.log(`model check: ${modelId} (${model}) answered 200 with ${keyEnv}`);
        return true;
    } catch (error) {
        console.error(`not measured: the model check on ${modelId} did not answer: ${String(error?.message ?? error).slice(0, 200)}`);
        return false;
    }
}

/** --stub-check: each planner's checkout plans one case through this eval's wrappers, on a scripted model and a fake machine. */
async function stubCheck(planners) {
    const c = LIVE.cases.find((x) => x.id === (args['stub-case'] ?? 'scopes-teamid-inverted'));
    const baseSha = await notesBase(path.join(WORK, 'base'), c.notes ?? 'full');
    const headSha = await headOf(REPO, path.join(WORK, 'pr'), baseSha, c.patches.map((p) => path.join(__dirname, 'live', 'patches', p)));
    const changed = (await runCommand('git', ['-C', REPO, 'diff', '--name-only', baseSha, headSha])).stdout.trim().split('\n')[0];
    let ok = true;
    const out = [];
    // Two scripts per checkout: `stop` (a large first read: the stop rule must fire) and `reader` (a small one: the second
    // reader must be asked). Each wrapper a paid run reads acts at least once in every planner's code.
    const SCRIPTS = { stop: { bigFirstTurn: true, needs: (n) => n.stopRule > 0, what: 'the stop rule fired' }, reader: { bigFirstTurn: false, needs: (n) => n.readerAsked > 0, what: 'the reader was asked' } };
    for (const planner of planners) {
        for (const [script, spec] of Object.entries(SCRIPTS)) {
            const r = await runChild(planner, {
                caseId: c.id, group: `stub-${script}`, repeat: 1, repo: REPO, baseSha, headSha, model: 'stub', loadEnv: false,
                stub: { changedFile: changed, plan: stub.planFor(require('./live/plans.json')[c.id], changed), bigFirstTurn: spec.bigFirstTurn },
                stacks: {}, recipeText: '', targets: [{ service: 'kodus-api', port: 3001, kind: 'http' }],
            });
            const n = r.trace?.counters ?? mech.newCounters();
            const acted = mech.actedIn(n);
            const tools = r.trace?.tools ?? [];
            // The wrappers ran when the runner's tool calls and answers were counted, and this script's mechanism acted.
            const wrapped = tools.length > 0 && (acted.planned || acted.noPlan) && spec.needs(n) && !String(r.failed ?? '').startsWith('planner process');
            ok = ok && wrapped;
            out.push({ planner: planner.name, sha: planner.sha, script, failed: r.failed, tools: tools.map((t) => `${t.name}${t.error ? '!' : ''}`), counters: n, stubTurns: r.stubTurns, probes: r.plan?.probes.length ?? 0 });
            console.log(`stub ${planner.name} · ${script}: ${wrapped ? `wrappers acted (${spec.what})` : `WRAPPERS DID NOT ACT (needed: ${spec.what})`} · tools ${tools.map((t) => `${t.name}${t.error ? '(refused)' : ''}`).join(',')} · stop rule ${n.stopRule} (${n.stopReasons.join(',')}) · reader asked ${n.readerAsked}, cut ${n.readerCut}, failures ${JSON.stringify(n.readerFailures)}, skipped ${n.readerSkippedLogged}+${n.readerSkippedSilent} · planned ${n.planned}, no_plan ${n.noPlan} · $.json written ${n.jsonPathWritten}, refused ${n.jsonPathRefused}, left in the plan ${n.jsonPathInPlan}${r.failed ? ` · failed: ${r.failed}` : ''}`);
        }
    }
    if (args.output) fs.writeFileSync(path.resolve(args.output), `${JSON.stringify({ eval: 'runtime-test-planner/live', stubCheck: true, case: c.id, planners: out }, null, 2)}\n`);
    return ok ? 0 : 1;
}

/** --stage=<name>: the stage's runs, kept in the stages directory, and what its rule says. */
async function runStage(name, planners) {
    const stage = STAGES[name];
    if (!stage) throw new Error(`unknown stage ${name} (${Object.keys(STAGES).join(', ')})`);
    const dir = path.resolve(args['stages-dir'] ?? path.join(WORK, 'stages'));
    fs.mkdirSync(dir, { recursive: true });
    const prior = [];
    for (const n of stage.needs ?? []) {
        const file = path.join(dir, `${n}.json`);
        if (!fs.existsSync(file)) throw new Error(`stage ${name} needs the runs of ${n} (${file}): run --stage=${n} first`);
        prior.push(...JSON.parse(fs.readFileSync(file, 'utf8')).runs);
    }
    console.log(`stage ${name}: ${stage.why}`);
    const rows = [];
    for (const id of stage.cases) {
        const c = LIVE.cases.find((x) => x.id === id);
        rows.push(...(await runCase(c, stage.group, pick(planners, stage.planners), repeatsOf(stage, id), name)));
        fs.writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify({ stage: name, partial: true, runs: rows }, null, 2)}\n`);
        if (rows.some((r) => outsideCause(r))) break; // the next cases would fail the same way
    }
    const report = printReport([...prior, ...rows]);
    const decision = decideStage(name, [...prior, ...rows]);
    fs.writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify({ stage: name, model: SCRIPTED ? null : MODEL, planners: planners.map(({ name: n, sha }) => ({ name: n, sha })), decision, ...report, runs: rows }, null, 2)}\n`);
    console.log(`\nstage ${name}: ${decision.verdict}${decision.next ? ` → run --stage=${decision.next}` : ''} · ${decision.why}`);
    return rows.some((r) => !r.bootFailure) ? 0 : 2;
}

async function main() {
    if (CHILD) return planChild(CHILD);
    fs.mkdirSync(WORK, { recursive: true });
    if (args['stub-check']) return stubCheck(await preparePlanners());
    if (!SCRIPTED) {
        orgRouteOrExit(MODEL); // no route: stop before any boot
        if (!(await modelAnswers(MODEL))) return 2; // a bad key or model name costs one tiny call, not a boot
    }
    if (args.stage) return runStage(String(args.stage), await preparePlanners());
    if (!CASES.length) {
        console.error('not measured: no case selected');
        return 2;
    }
    const planners = await preparePlanners();
    const rows = [];
    for (const group of GROUPS) {
        for (const c of CASES) {
            // cases.json `compares`: a branch planner runs only the cases of its comparison.
            rows.push(...(await runCase(c, group, plannersFor(c, planners, LIVE.cases))));
            // What is measured so far, kept if a later case or the host stops.
            if (args.output) fs.writeFileSync(path.resolve(args.output), `${JSON.stringify({ eval: 'runtime-test-planner/live', partial: true, runs: rows }, null, 2)}\n`);
        }
    }
    const report = printReport(rows);
    const result = {
        eval: 'runtime-test-planner/live',
        model: SCRIPTED ? null : MODEL,
        planner: SCRIPTED ? `fixed plans (${path.relative(__dirname, PLAN_FROM)})` : 'live (worker)',
        planners: planners.map(({ name, sha }) => ({ name, sha })),
        baseSha: LIVE.baseSha,
        repeats: REPEATS,
        groups: GROUPS,
        ...report,
        runs: rows,
    };
    if (args.output) fs.writeFileSync(path.resolve(args.output), `${JSON.stringify(result, null, 2)}\n`);
    return rows.some((r) => !r.bootFailure) ? 0 : 2;
}

main()
    .then((code) => process.exit(code))
    .catch((error) => {
        console.error(`not measured: ${String(error?.message ?? error).slice(0, 600)}`);
        process.exit(2);
    });
