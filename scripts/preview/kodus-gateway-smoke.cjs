/**
 * Opt-in live smoke. Uses only a synthetic diff and no wallet or PR actions.
 * node --env-file=.env -r ts-node/register/transpile-only -r tsconfig-paths/register scripts/preview/kodus-gateway-smoke.cjs --live
 */
if (!process.argv.includes('--live'))
    throw new Error('Pass --live to spend API credits');
const { LLM } = require('../../libs/llm/llm');
const { setLlmObservability } = require('../../libs/llm/llm-observability');
const {
    ObservabilityService,
} = require('../../libs/core/log/observability.service');
const {
    kodusUsageCostUsd,
} = require('../../libs/llm/providers/kodus/usage-cost');
const { readReceipt } = require('../../libs/llm/providers/kodus/receipt');
const {
    offerings,
    endpoints,
} = require('../../libs/llm/providers/kodus/routes');
const assert = require('node:assert/strict');

// Exercise the production span mapper without exporting a synthetic charge.
const obs = Object.create(ObservabilityService.prototype);
obs.getObsInstance = () => ({ getContext: () => undefined });
let attributes;
obs.runInSpan = (_name, run) =>
    run({ setAttributes: (a) => Object.assign(attributes, a) });
setLlmObservability(obs);
const selections = [
    'deepseek-v4.1-flash-1017',
    'glm-5.3-flash',
    'qwen4-35b-a3b-abliterated',
];
process.env.API_KODUS_PROVIDER_MODELS = selections.join(',');
const transport = global.fetch;
let requests = 0;
let inject = false;
let injected = false;
global.fetch = async (url, init) => {
    const target = String(url);
    if (target.endsWith('/models')) return transport(url, init);
    assert.ok(
        Object.values(endpoints).some(
            (base) => target === base + '/chat/completions',
        ),
    );
    const body = JSON.parse(init.body);
    assert.ok(
        body.max_tokens > 0 &&
            body.max_tokens <= 128 &&
            init.body.length < 4096,
    );
    if (inject && target.startsWith(endpoints.silk + '/')) {
        injected = true;
        return new Response(null, { status: 503 });
    }
    assert.ok(++requests <= 4, 'Paid call limit reached');
    return transport(url, init);
};
async function run() {
    for (const model of [...selections, selections[0]]) {
        attributes = {};
        const start = Date.now();
        const answer = await LLM.run({
            byokConfig: { provider: 'kodus', apiKey: '', model },
            runName: 'gatewaySmoke',
            user: 'Review this diff. Reply with the one incorrect operator only.\n- function add(a,b){return a+b}\n+ function add(a,b){return a-b}',
            maxOutputTokens: 128,
            timeoutMs: 30000,
        });
        const receipt = readReceipt(attributes.kodusReceipt, model);
        assert.ok(receipt, 'Missing quote for ' + model);
        const expected = offerings.find((o) => o.id === model).routes[
            inject ? 1 : 0
        ];
        assert.equal(receipt.upstream, expected.upstream);
        assert.equal(receipt.fallback, inject);
        assert.ok(!inject || injected);
        const { input, output, cacheRead, cacheWrite } = attributes.tu;
        assert.ok(input > 0 && output > 0);
        const cost = kodusUsageCostUsd(
            { input, output, cacheRead, cacheWrite },
            receipt.pricing,
        );
        console.log(
            'SMOKE',
            JSON.stringify({
                model,
                upstream: receipt.upstream,
                forced503: inject,
                input,
                output,
                cost,
                elapsedMs: Date.now() - start,
                foundOperator: answer.includes('-'),
            }),
        );
        assert.ok(answer.trim().length > 0);
        inject = model === selections[2];
    }
}
run().catch((err) => {
    console.error(
        'Smoke failed',
        err.name,
        err.statusCode,
        err instanceof assert.AssertionError ? err.message : '',
    );
    process.exitCode = 1;
});
