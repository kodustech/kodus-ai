#!/usr/bin/env node
// Eval wiring smoke — the PR check. No keys, no cost, a few minutes.
//
// The replay evals call production code directly, so a refactor that renames a
// method, moves a file or adds a dependency breaks the EVAL without breaking the
// engine. Until now that surfaced only in the post-merge suite, as "INFRA error"
// in every model, and was indistinguishable from a bad key — the suite stayed
// red for two weeks and was switched off (resolveTaskSlot, agent-loop.ts, the
// review-chain manifest all drifted this way).
//
// This runs every model-backed eval end-to-end against a scripted local model
// (evals/shared/fake-llm-server.js) through an org's BYOK route, plus the
// deterministic evals. It measures nothing. It fails when the harness can no
// longer drive the engine, in the PR that broke it.
//
// It also records every repo file each step loads (shared/trace-loaded.js) and
// fails if one falls outside the PR workflow's `paths` filter, so the check
// can't stop firing for code the evals depend on. With --engine-files=<file> it
// writes what finder-recall loaded, and with --kody-rules-files=<file> what the
// kody-rules eval loaded, and with --eval-files-dir=<dir> what every step
// loaded (<dir>/<step>.txt, for evals/nightly-evals.js): the nightly measures
// each one only when one of its files changed.
//
//   node evals/wiring-smoke.js [--jobs=1|2] [--only=<step>] [--engine-files=<file>] [--kody-rules-files=<file>] [--eval-files-dir=<dir>] [--results=<file>]
//
// --results writes one entry per step ({ step, ok, problem, ms, calls }), which
// evals/stage-signals.js turns into one quality signal per review stage.
//
// Exit: 0 every step drove the engine / 1 at least one step broke.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { startFakeLlmServer } = require('./shared/fake-llm-server');
const { readTrace, uncovered } = require('./shared/engine-files');
const { DECOY: REPO_INSTRUCTIONS_DECOY } = require('./repo-instructions/cases');
const { resultProblems, tokensProblems } = require('./shared/eval-result');

const ROOT = path.join(__dirname, '..');
const PR_WORKFLOW = '.github/workflows/code-review-evals-pr.yml';
// A repository written for the scripted model (evals/investigation/wiring-case.json):
// production's stage reviews it on a local clone, with no GitHub fetch.
const FINDER_CASE = 'wiring-scripted-finding';
// Each step takes seconds against the scripted model. Minutes means it hangs
// (a finished eval that never exits), which is a break in its own right.
const STEP_TIMEOUT_MS = 3 * 60 * 1000;

function run(cmd, args, env) {
    return new Promise((resolve) => {
        const started = Date.now();
        const child = spawn(cmd, args, {
            cwd: ROOT,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, STEP_TIMEOUT_MS);
        child.stdout.on('data', (chunk) => {
            output += chunk;
        });
        child.stderr.on('data', (chunk) => {
            output += chunk;
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code, timedOut, output, ms: Date.now() - started });
        });
    });
}

function prWorkflowPaths() {
    const yaml = require('js-yaml');
    const workflow = yaml.load(
        fs.readFileSync(path.join(ROOT, PR_WORKFLOW), 'utf8'),
    );
    return workflow?.on?.pull_request?.paths || [];
}

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

// What a step's result must carry (evals/README.md rule 13): the shared result
// (its question, each case's sentence, its tokens and time), or for the two
// runners with a shape of their own, their tokens and time. A step that
// reached the scripted model and records no call has stopped counting.
function resultProblem(step, file) {
    const result = readJson(file);
    if (!result) return 'wrote no result';
    const tokens = step.result === 'finder' ? result.usage : result.tokens;
    const problems =
        step.result === 'shared'
            ? resultProblems(result)
            : tokensProblems(tokens);
    if (!problems.length && step.model && !(tokens.calls >= 1))
        problems.push('recorded no model call');
    return problems.length
        ? `result: ${problems.slice(0, 3).join('; ')}`
        : null;
}

async function main() {
    const onlyStep = (
        process.argv.find((a) => a.startsWith('--only=')) || ''
    ).split('=')[1];
    const engineFilesOut = (
        process.argv.find((a) => a.startsWith('--engine-files=')) || ''
    ).split('=')[1];
    const kodyRulesFilesOut = (
        process.argv.find((a) => a.startsWith('--kody-rules-files=')) || ''
    ).split('=')[1];
    const evalFilesDir = (
        process.argv.find((a) => a.startsWith('--eval-files-dir=')) || ''
    ).split('=')[1];
    const resultsOut = (
        process.argv.find((a) => a.startsWith('--results=')) || ''
    ).split('=')[1];
    const jobs = Number(
        process.argv.find((a) => a.startsWith('--jobs='))?.slice(7) ?? 1,
    );
    if (![1, 2].includes(jobs))
        throw new Error('Expected --jobs=1 or --jobs=2');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-wiring-'));
    const finderOut = path.join(scratch, 'finder-recall-eval-fake.json');
    const heavyOut = path.join(scratch, 'heavy-recall-eval-fake.json');
    const heavyDump = path.join(scratch, 'heavy-dump');
    const managedOut = path.join(scratch, 'finder-recall-managed.json');
    const traceDir = path.join(scratch, 'trace');
    const reviewCasesFile = path.join(scratch, 'review-cases.json');
    fs.writeFileSync(
        reviewCasesFile,
        JSON.stringify({ cases: require('./review-rounds/cases').cases }),
    );

    const envFor = (server) => ({
        ...process.env,
        EVAL_FAKE_LLM_URL: server.url,
        EVAL_FAKE_LLM_KEY: 'fake',
        // The scripted model is an org's BYOK custom endpoint: listed, as ops
        // list a schema-capable proxy, so it gets json_schema the way Fireworks
        // does (libs/llm/structured-output-gate.ts).
        API_TRUST_JSON_SCHEMA_BASE_URLS: new URL(server.url).host,
        // The judge scores the one scripted finding against the goldens through
        // the same local server, so scoring is exercised without a key.
        JUDGE_MODEL: 'gpt-eval-fake',
        JUDGE_BASE_URL: server.url,
        JUDGE_API_KEY: 'fake',
        RECALL_DUMP: '',
        TRACE_LOADED_DIR: traceDir,
        NODE_OPTIONS:
            `${process.env.NODE_OPTIONS || ''} --require ${path.join(__dirname, 'shared', 'trace-loaded.js')}`.trim(),
    });

    // `model: true` steps must reach the scripted model at least once — a step
    // that exits 0 without calling it proves nothing about the engine path.
    // `result` steps write their result (--output, added when not given), and
    // it must carry what resultProblem() asks.
    const steps = [
        {
            name: 'preflight',
            args: ['evals/engine-gate.js', '--profile=harness'],
        },
        // Replays recorded model output; only prose recovery reaches the model.
        {
            name: 'parse',
            result: 'shared',
            model: true,
            args: ['evals/parse/run.js', '--model=eval-fake', '--gate'],
        },
        // Every case reaches the scripted model, whose answer yields no finding.
        {
            name: 'prose-recovery',
            result: 'shared',
            model: true,
            args: [
                'evals/prose-recovery/run.js',
                '--model=eval-fake',
                '--gate',
            ],
        },
        { name: 'review-chain', args: ['evals/review-chain/run.js', '--gate'] },
        {
            name: 'shape-invariance',
            args: ['evals/review-chain/shape-invariance.js', '--gate'],
        },
        {
            name: 'verifier-verdict',
            args: ['evals/verifier-verdict/run.js', '--gate'],
        },
        // The scripted model answers nothing usable: this measures the local fallback.
        {
            name: 'format',
            result: 'shared',
            model: true,
            args: ['evals/format/run.js', '--model=eval-fake', '--gate'],
        },
        // The stage, its MCP adapter over HTTP and a Jira MCP answering from the cases.
        {
            name: 'business-logic',
            result: 'shared',
            model: true,
            args: [
                'evals/business-logic/run.js',
                '--model=eval-fake',
                '--gate',
            ],
        },
        {
            name: 'business-logic-requirements',
            result: 'shared',
            model: true,
            args: [
                'evals/business-logic-requirements/run.js',
                '--model=eval-fake',
                '--gate',
            ],
        },
        {
            name: 'approval-risk',
            result: 'shared',
            model: true,
            args: [
                'evals/approval-risk/run.js',
                '--model=eval-fake',
                '--set=controlled',
                '--gate',
            ],
        },
        {
            name: 'pr-risk',
            result: 'shared',
            model: true,
            args: ['evals/pr-risk/run.js', '--model=eval-fake', '--gate'],
        },
        {
            name: 'approval-risk-shared',
            result: 'shared',
            model: true,
            args: [
                'evals/approval-risk/run.js',
                '--model=eval-fake',
                '--set=full-balanced',
                '--compare-shared',
                '--ids=pylint-dev/pylint#7537',
            ],
        },
        // The cases bring their repository: the scripted model reads it through the local sandbox.
        {
            name: 'memories',
            result: 'shared',
            model: true,
            args: ['evals/memories/run.js', '--model=eval-fake', '--gate'],
        },
        // The security scan's engine over a repository written for it: map,
        // lenses, verify and finalize reach the scripted model; nothing ships.
        {
            name: 'security-scan',
            result: 'shared',
            model: true,
            // Exercise CI's key-free startup even on a configured dev machine.
            env: {
                API_CRYPTO_KEY: '',
                DOTENV_CONFIG_PATH:
                    process.platform === 'win32' ? 'NUL' : '/dev/null',
            },
            check: ({ result, verdictPrompts }) => {
                const droveLenses =
                    result?.cases?.length &&
                    result.cases.every(
                        (c) =>
                            c.coverage?.done > 0 &&
                            Object.entries(c.coverage.modelCalls ?? {}).some(
                                ([name, count]) =>
                                    /^security-scan-(authz|injection|ssrf|data_exposure|secret_identity|misconfiguration|resource_exhaustion)$/.test(
                                        name,
                                    ) && count > 0,
                            ),
                    );
                if (!droveLenses)
                    return `scan reached no completed lens unit: ${JSON.stringify(result?.cases?.map((c) => c.coverage))}`;
                if (!verdictPrompts.length) return 'scan reached no verifier';
                return null;
            },
            args: [
                'evals/security-scan/run.js',
                '--model=eval-fake',
                '--set=wiring',
                '--budget=1',
            ],
        },
        // Each team's custom agents through production's stage on a repository
        // written for it: the gate holds what the review hands every agent (its
        // globs, an ignored file a glob names, a disabled agent), no model needed.
        {
            name: 'custom-agents',
            result: 'shared',
            model: true,
            args: ['evals/custom-agents/run.js', '--model=eval-fake', '--gate'],
        },
        // The steps after the agents (evals/funnel), each through its production
        // method on its control pair: a repository written for it, so no GitHub
        // fetch. Anchoring calls no model. Each name is written out: the specs
        // read them.
        {
            name: 'funnel-anchoring',
            result: 'shared',
            args: ['evals/funnel/anchoring/run.js', '--gate', '--controls'],
        },
        {
            name: 'funnel-dedup',
            result: 'shared',
            model: true,
            args: [
                'evals/funnel/dedup/run.js',
                '--model=eval-fake',
                '--gate',
                '--controls',
            ],
        },
        {
            name: 'funnel-severity',
            result: 'shared',
            model: true,
            args: [
                'evals/funnel/severity/run.js',
                '--model=eval-fake',
                '--gate',
                '--controls',
            ],
        },
        // The severity step on two PRs of the severity dataset: one call per PR, each level mapped back.
        {
            name: 'severity-levels',
            result: 'shared',
            model: true,
            args: [
                'evals/severity-levels/run.js',
                '--model=eval-fake',
                '--gate',
                '--limit=2',
                '--concurrency=1',
            ],
        },
        {
            name: 'suggestion-enrichment',
            result: 'shared',
            model: true,
            args: [
                'evals/suggestion-enrichment/run.js',
                '--model=eval-fake',
                '--judge=eval-fake',
                '--gate',
                '--limit=2',
                '--concurrency=1',
            ],
        },
        {
            name: 'funnel-verify',
            result: 'shared',
            model: true,
            args: [
                'evals/funnel/verify/run.js',
                '--model=eval-fake',
                '--gate',
                '--controls',
            ],
        },
        {
            name: 'finder-recall',
            model: true,
            result: 'finder',
            args: [
                'evals/investigation/run-recall.js',
                '--model=eval-fake',
                `--cases=${FINDER_CASE}`,
                '--concurrency=1',
                `--output=${finderOut}`,
            ],
            // The scripted model submits one finding; it must survive to scoring,
            // otherwise a parse/verify break that drops everything would pass.
            check: () => {
                const findings =
                    readJson(finderOut)?.rows?.[0]?.metadata?.findings;
                return findings >= 1
                    ? null
                    : `expected the scripted finding to reach scoring, got findings=${findings}`;
            },
        },
        // The same review in heavy mode (evals/heavy-recall): the lenses must run
        // next to the generalist and the scripted finding still reach scoring.
        {
            name: 'heavy-recall',
            model: true,
            result: 'finder',
            env: { RECALL_DUMP: heavyDump },
            args: [
                'evals/heavy-recall/run.js',
                '--model=eval-fake',
                `--cases=${FINDER_CASE}`,
                '--concurrency=1',
                `--output=${heavyOut}`,
            ],
            check: () => {
                const findings =
                    readJson(heavyOut)?.rows?.[0]?.metadata?.findings;
                const dump = readJson(
                    path.join(heavyDump, `${FINDER_CASE}.raw.txt`),
                );
                const lenses = (dump?.finderPasses || [])
                    .flatMap((run) => run.passes || [])
                    .filter((p) => String(p.label).startsWith('lens-')).length;
                if (!lenses)
                    return 'expected the heavy review to run its lenses, got none';
                return findings >= 1
                    ? null
                    : `expected the scripted finding to reach scoring, got findings=${findings}`;
            },
        },
        // An org with no model config: the same review on Kodus's default model and
        // key (the managed route, libs/llm/managed-slot.ts), its Fireworks endpoint
        // pointed at the scripted model. The evals measure every model on BYOK
        // (evals/shared/model-route.js); this proves the managed route still works.
        {
            name: 'managed-route',
            model: true,
            result: 'finder',
            // Production's own variables for the managed default: Kodus's key and Fireworks's endpoint.
            envForServer: (server) => ({
                API_FIREWORKS_API_KEY: 'fake',
                API_FIREWORKS_BASE_URL: server.url,
            }),
            args: [
                'evals/investigation/run-recall.js',
                '--model=kodus-managed',
                `--cases=${FINDER_CASE}`,
                '--concurrency=1',
                `--output=${managedOut}`,
            ],
            check: ({ models }) => {
                const managed = Object.keys(models).filter((m) =>
                    /^accounts\/fireworks\/models\//.test(m),
                );
                if (!managed.length)
                    return `no call reached Kodus's default model (asked for: ${Object.keys(models).join(', ') || 'nothing'})`;
                const findings =
                    readJson(managedOut)?.rows?.[0]?.metadata?.findings;
                return findings >= 1
                    ? null
                    : `expected the scripted finding to reach scoring on the managed route, got findings=${findings}`;
            },
        },
        // Production's review of one merged PR (a real clone of its head; the
        // smallest repository). The scripted model's compile answer scopes the
        // rule to no file, so this proves the compile, sandbox, fetch and stage
        // path; the judge is reached on real models (nightly, Friday).
        {
            name: 'kody-rules',
            result: 'shared',
            model: true,
            args: [
                'evals/kody-rules/real-agent.js',
                '--dataset=github-cases',
                '--model=eval-fake',
                '--runs=1',
                '--cases=typeorm/typeorm#12421::no-any-type',
                '--quality',
                '--judge=eval-fake',
            ],
            // The scripted model never lands a finding on a violation site, so
            // the judge is not called here: this proves the quality block,
            // latency and per-run tokens are written, not what the judge says.
            check: ({ result }) =>
                result?.quality?.judge === 'eval-fake' &&
                result.quality.judgeErrors === 0 &&
                Number.isFinite(result.latency?.stageMsP50) &&
                Array.isArray(result.tokensByRun) &&
                result.tokensByRun.length > 0
                    ? null
                    : 'expected the quality block for the eval-fake judge with no judge error, the stage latency and the per-run tokens in the result',
        },
        // The finder reads the target branch's CLAUDE.md through
        // readRepoInstruction; the verifier receives that instruction.
        {
            name: 'repo-instructions',
            result: 'shared',
            model: true,
            args: [
                'evals/repo-instructions/run.js',
                '--model=eval-fake',
                '--cases=typeorm/typeorm#12421::no-any-type',
            ],
            check: ({ verdictPrompts, finderToolResults }) => {
                if (
                    !finderToolResults.some((result) =>
                        result.includes(REPO_INSTRUCTIONS_DECOY),
                    )
                ) {
                    return 'expected the finder to read the CLAUDE.md through readRepoInstruction, no tool result carried it';
                }
                if (
                    !verdictPrompts.some(
                        (prompt) =>
                            prompt.includes('labeled repo_instruction') &&
                            prompt.includes(REPO_INSTRUCTIONS_DECOY),
                    )
                ) {
                    return `expected a verifier prompt carrying the CLAUDE.md, got ${verdictPrompts.length} verifier prompt(s) without it`;
                }
                return null;
            },
        },
        {
            name: 'pr-summary',
            result: 'shared',
            model: true,
            args: ['evals/pr-summary/run.js', '--model=eval-fake', '--gate'],
        },
        {
            name: 'implementation-check',
            result: 'shared',
            model: true,
            args: [
                'evals/implementation-check/run.js',
                '--model=eval-fake',
                '--limit=3',
            ],
        },
        {
            name: 'reference-detection',
            result: 'shared',
            model: true,
            args: ['evals/reference-detection/run.js', '--model=eval-fake'],
        },
        {
            name: 'reply-addressing',
            result: 'shared',
            model: true,
            args: [
                'evals/reply-addressing/run.js',
                '--model=eval-fake',
                '--limit=2',
            ],
        },
        {
            name: 'conversation',
            result: 'shared',
            model: true,
            args: ['evals/conversation/run.js', '--model=eval-fake', '--gate'],
        },
        {
            name: 'member-chat',
            result: 'shared',
            model: true,
            args: ['evals/member-chat/run.js', '--model=eval-fake', '--gate'],
        },
        {
            name: 'thread-rule',
            result: 'shared',
            model: true,
            args: [
                'evals/thread-actions/run.js',
                '--model=eval-fake',
                '--kind=rule',
                '--gate',
            ],
        },
        {
            name: 'thread-memory',
            result: 'shared',
            model: true,
            args: [
                'evals/thread-actions/run.js',
                '--model=eval-fake',
                '--kind=memory',
                '--gate',
            ],
        },
        {
            name: 'thread-rule-offers',
            result: 'shared',
            model: true,
            args: [
                'evals/thread-actions/run.js',
                '--model=eval-fake',
                '--kind=rule',
                '--metric=offers',
                '--gate',
            ],
        },
        {
            name: 'thread-memory-offers',
            result: 'shared',
            model: true,
            args: [
                'evals/thread-actions/run.js',
                '--model=eval-fake',
                '--kind=memory',
                '--metric=offers',
                '--gate',
            ],
        },
        {
            name: 'review-rounds',
            result: 'shared',
            model: true,
            args: [
                'evals/review-rounds/run.js',
                '--model=eval-fake',
                `--cases-file=${reviewCasesFile}`,
                '--case=R2,K1',
                '--reps=1',
                `--output=${path.join(scratch, 'review-rounds.json')}`,
            ],
        },
        {
            name: 'review-lifecycle',
            result: 'own',
            model: true,
            args: [
                'evals/review-rounds/lifecycle.js',
                '--model=eval-fake',
                '--reps=1',
                '--wiring-smoke',
                `--output=${path.join(scratch, 'review-lifecycle.json')}`,
            ],
        },
    ].filter((step) => !onlyStep || step.name === onlyStep);
    // Each worker owns its fake endpoint, so another step cannot satisfy
    // the model-call assertions or contaminate verdicts and tool results.
    if (!steps.length) {
        throw new Error(`Unknown wiring step: ${onlyStep}`);
    }

    const results = [];
    let next = 0;
    async function worker() {
        const server = await startFakeLlmServer();
        try {
            const env = envFor(server);
            while (next < steps.length) {
                const index = next++;
                await runStep(steps[index], index, server, env);
            }
        } finally {
            await server.close();
        }
    }
    async function runStep(step, index, server, env) {
        const given = step.args.find((a) => a.startsWith('--output='));
        const resultFile = given
            ? given.slice('--output='.length)
            : path.join(scratch, `${step.name}-result.json`);
        const args =
            step.result && !given
                ? [...step.args, `--output=${resultFile}`]
                : step.args;
        const before = server.stats.requests;
        const modelsBefore = { ...server.stats.byModel };
        const verdictsBefore = server.stats.verdictPrompts.length;
        const toolResultsBefore = server.stats.finderToolResults.length;
        const { code, timedOut, output, ms } = await run(
            process.execPath,
            args,
            {
                ...env,
                ...step.env,
                ...step.envForServer?.(server),
                TRACE_LOADED_LABEL: step.name,
            },
        );
        const calls = server.stats.requests - before;
        const models = Object.fromEntries(
            Object.entries(server.stats.byModel)
                .map(([m, n]) => [m, n - (modelsBefore[m] || 0)])
                .filter(([, n]) => n > 0),
        );
        let problem = null;
        if (timedOut)
            problem = `did not exit within ${STEP_TIMEOUT_MS / 60000} min`;
        else if (code !== 0) problem = `exit ${code}`;
        else if (step.model && calls === 0) problem = 'never reached the model';
        else if (step.check) {
            problem = step.check({
                models,
                result: readJson(resultFile),
                verdictPrompts:
                    server.stats.verdictPrompts.slice(verdictsBefore),
                finderToolResults:
                    server.stats.finderToolResults.slice(toolResultsBefore),
            });
        }
        if (!problem && step.result) problem = resultProblem(step, resultFile);
        results[index] = { step, problem, calls, ms, output };
        console.log(
            `${problem ? '❌' : '✅'} ${step.name.padEnd(17)} ${String(Math.round(ms / 1000)).padStart(3)}s${step.model ? `  model calls=${calls}` : ''}${problem ? `  — ${problem}` : ''}`,
        );
    }

    await Promise.all(
        Array.from({ length: Math.min(jobs, steps.length) }, worker),
    );

    // The PR check must fire on every file an eval loads. A step whose trace
    // lacks its own runner was not recorded properly; trusting it would narrow
    // the filter check and let the nightly skip real changes.
    const loaded = fs.existsSync(traceDir) ? readTrace(traceDir) : [];
    const untraced = steps.filter(
        (step) =>
            !(
                fs.existsSync(traceDir) &&
                readTrace(traceDir, step.name).includes(step.args[0])
            ),
    );
    const outside = uncovered(loaded, prWorkflowPaths());
    const coverageProblem = untraced.length
        ? `incomplete trace for ${untraced.map((step) => step.name).join(', ')} — its runner is missing from what it loaded`
        : outside.length
          ? `${outside.length} loaded file(s) outside the paths filter of ${PR_WORKFLOW}, e.g. ${outside.slice(0, 5).join(', ')}`
          : null;
    console.log(
        `${coverageProblem ? '❌' : '✅'} ${'pr paths filter'.padEnd(17)} ${loaded.length} repo files loaded${coverageProblem ? `  — ${coverageProblem}` : ', all covered'}`,
    );

    if (engineFilesOut) {
        const finderFiles = fs.existsSync(traceDir)
            ? readTrace(traceDir, 'finder-recall')
            : [];
        fs.writeFileSync(engineFilesOut, `${finderFiles.join('\n')}\n`);
        console.log(
            `   engine files for the nightly: ${finderFiles.length} → ${engineFilesOut}`,
        );
    }
    if (evalFilesDir) {
        fs.mkdirSync(evalFilesDir, { recursive: true });
        for (const step of steps) {
            const files = fs.existsSync(traceDir)
                ? readTrace(traceDir, step.name)
                : [];
            fs.writeFileSync(
                path.join(evalFilesDir, `${step.name}.txt`),
                `${files.join('\n')}\n`,
            );
        }
        console.log(
            `   files per step for the nightly: ${steps.length} lists → ${evalFilesDir}`,
        );
    }
    if (kodyRulesFilesOut) {
        const kodyRulesFiles = fs.existsSync(traceDir)
            ? readTrace(traceDir, 'kody-rules')
            : [];
        fs.writeFileSync(kodyRulesFilesOut, `${kodyRulesFiles.join('\n')}\n`);
        console.log(
            `   kody-rules files for the nightly: ${kodyRulesFiles.length} → ${kodyRulesFilesOut}`,
        );
    }
    fs.rmSync(scratch, { recursive: true, force: true });
    if (resultsOut) {
        const entries = results.map((r) => ({
            step: r.step.name,
            ok: !r.problem,
            problem: r.problem,
            ms: Math.round(r.ms),
            calls: r.calls,
        }));
        // The trace check fails the smoke on its own; recorded as an entry no stage
        // claims, so evals/stage-signals.js reads every stage as untrusted, not green.
        entries.push({
            step: 'pr-paths-filter',
            ok: !coverageProblem,
            problem: coverageProblem,
            ms: 0,
            calls: 0,
        });
        fs.writeFileSync(resultsOut, `${JSON.stringify(entries, null, 2)}\n`);
    }

    const broken = results.filter((r) => r.problem);
    if (!broken.length && !coverageProblem) {
        console.log('\nEvery eval still drives the engine.');
        return 0;
    }
    if (coverageProblem && !broken.length) {
        console.log(
            untraced.length
                ? '\nThe load trace is incomplete; its file lists cannot be trusted.'
                : `\nAdd the missing paths to ${PR_WORKFLOW} so the PR check runs when they change.`,
        );
        return 1;
    }
    for (const r of broken) {
        const tail = r.output
            .split('\n')
            .filter((line) => line.trim())
            .slice(-40)
            .join('\n');
        console.log(
            `\n──── ${r.step.name}: ${r.problem} ────\n$ node ${r.step.args.join(' ')}\n${tail}`,
        );
    }
    console.log(
        `\n${broken.length} eval(s) can no longer drive the engine. Fix the eval in this PR — the nightly would only report it as INFRA.`,
    );
    return 1;
}

main()
    .then((code) => process.exit(code))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
