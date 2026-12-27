// The stub check (live.js --stub-check): a planner checkout plans one case
// through this eval's wrappers (the runner, its tools, the worker's log) with
// model turns scripted here and a machine that answers from a table. No key,
// no model route, no Docker. It proves the counters a paid run reads are
// wired in that planner's code; it says nothing about any model.
//
// The script, one tool turn after another:
// 1. read_file of the changed file, reported as a large turn, so the plan's
//    token budget is near its end and the stop rule has a reason to fire;
// 2. submit_plan whose sign-in capture is written `$.json.data.accessToken`
//    (the path PR 3228 refuses);
// 3. and after: submit_plan with `$.data.accessToken`.
// A turn with no tools is the second reader: it finds no gap.
// With `bigFirstTurn: false` the first read is small, so the budget leaves room
// for the second reader in every planner (the stop rule does not fire).
const { PINNED_IMAGE_ID } = require('./local-env');

/** A large first turn: past what the stop policy leaves for the next step of a live plan. */
const BIG_TURN_TOKENS = 90_000;

/** The wire prompt as the SDK prompt the budget reads (planner-host.spec.ts budgetPrompt, without its checks). */
function sdkPrompt(frames) {
    return frames.map((frame) => {
        if (frame.role === 'assistant') return { ...frame, content: frame.content.map((part) => (part.type === 'tool-call' ? { ...part, input: part.input } : part)) };
        if (frame.role === 'tool') {
            return {
                ...frame,
                content: frame.content.map((part) => {
                    const o = part.output;
                    if (o.type === 'execution-denied') return { ...part, output: { type: o.type, reason: o.reason } };
                    return { ...part, output: { type: o.type, value: o.value } };
                }),
            };
        }
        return frame;
    });
}

/** The case's fixed plan as a planner would submit it for an unmapped file (plain JSON: it travels to the child in the job file). */
function planFor(fixed, changedFile) {
    return { probes: fixed.probes.map((p) => ({ ...p, via: changedFile })), tests: [], claims: [], cannotProve: [] };
}

/** The plan with its sign-in capture written `capturePath`. */
function withTokenPath(plan, capturePath) {
    return {
        ...plan,
        probes: plan.probes.map((p) => ({ ...p, given: (p.given ?? []).map((g) => (g.capture?.token ? { ...g, capture: { ...g.capture, token: capturePath } } : g)) })),
    };
}

const usage = (input, output) => ({ inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: output, text: output, reasoning: 0 } });

/** A RuntimeModelTurnProvider (libs/runtime/api/domain/model-turn.ts) that answers from the script above. */
class ScriptedModelTurns {
    constructor(script) {
        this.script = script;
        this.toolTurns = 0;
        /** Each turn: which tools it was offered and what it answered, for the report. */
        this.turns = [];
    }

    next(tools) {
        const names = tools.map((t) => t.name);
        if (!names.length) return { kind: 'reader', content: [{ type: 'text', text: '{"gaps":[]}' }], finishReason: { unified: 'stop', raw: 'stop' }, usage: usage(2_000, 20) };
        this.toolTurns++;
        const call = (toolName, input, tokens) => ({
            kind: toolName,
            content: [{ type: 'tool-call', toolCallId: `stub-${this.toolTurns}`, toolName, input: JSON.stringify(input) }],
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: usage(tokens, 200),
        });
        if (this.toolTurns === 1 && names.includes('read_file')) return call('read_file', { path: this.script.changedFile }, this.script.bigFirstTurn === false ? 4_000 : BIG_TURN_TOKENS);
        if (!names.includes('submit_plan')) return call(names[0], {}, 2_000);
        const plan = withTokenPath(this.script.plan, this.toolTurns <= 2 ? '$.json.data.accessToken' : '$.data.accessToken');
        return call('submit_plan', plan, 4_000);
    }

    async complete(input) {
        try {
            return await this.turn(input);
        } catch (e) {
            process.stderr.write(`stub model turn failed: ${e?.stack ?? e}\n`);
            throw e;
        }
    }

    async turn(input) {
        const call = input.request.call;
        const lease = await input.modelCallBudget.before({ ...call, prompt: sdkPrompt(call.prompt), maxOutputTokens: input.maxOutputTokens });
        const { kind, ...response } = this.next(call.tools ?? []);
        this.turns.push({ offered: (call.tools ?? []).map((t) => t.name), answered: kind });
        await lease.finish({ outcome: 'completed', usage: response.usage });
        return {
            generation: {
                ...response,
                warnings: [],
                usage: { reported: true, inputTokens: { total: response.usage.inputTokens.total }, outputTokens: { total: response.usage.outputTokens.total } },
            },
        };
    }
}

/** The answers of the kodus-ai API to the stub's requests: enough for a sign-in and the scopes route. */
const ANSWERS = {
    'POST /auth/signUp': [201, { data: { uuid: 'u1' } }],
    'POST /auth/login': [201, { data: { accessToken: 'stub-token' } }],
    'GET /team': [200, { data: [{ uuid: '11111111-1111-4111-8111-111111111111' }] }],
    'GET /parameters/code-review-scopes': [200, { data: [] }],
};

/** The base machine of the stub check: probes answer from ANSWERS, commands answer nothing, a reset does nothing. */
class FakeEnv {
    constructor() {
        this.sent = [];
        this.phase = 'plan';
    }

    async probe(claimId, probe, stepId) {
        const spec = probe.spec;
        const base = { stepId, executor: 'observer', imageId: PINNED_IMAGE_ID, vmHealth: 'ok' };
        if (spec.kind !== 'http') return { code: 'transport_lost', stepId };
        const route = `${spec.method} ${spec.path.split('?')[0]}`;
        const [status, body] = ANSWERS[route] ?? [404, { message: 'not found' }];
        const text = JSON.stringify({ ...body, statusCode: status });
        this.sent.push({ side: claimId, phase: this.phase, method: spec.method, path: spec.path, status });
        return { ...base, requests: [{ method: spec.method, route: spec.path.split('?')[0], status }], durationMs: 1, transport: 'ok', http: { status, headers: { 'content-type': 'application/json' }, body: text } };
    }

    async exec(_claimId, req) {
        return { stepId: req.stepId, exitCode: 0, stdout: '', stderr: '', truncated: false, durationMs: 1, transport: 'ok' };
    }

    async reset() {}

    async release() {}
}

module.exports = { ScriptedModelTurns, FakeEnv, planFor, withTokenPath, ANSWERS };
