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
const full = process.argv.includes('--matrix');
const filter = process.argv
    .find((a) => a.startsWith('--models='))
    ?.slice(9)
    .split(',');
const selections = (
    full
        ? offerings.map((o) => o.id)
        : [
              'deepseek-v4.1-flash-1214',
              'glm-5.3-flash',
              'qwen4-35b-a3b-abliterated',
          ]
).filter((id) => !filter || filter.includes(id));
assert.ok(
    selections.length && (!filter || selections.length === filter.length),
);
let maxTokens = 128;
process.env.API_KODUS_PROVIDER_MODELS = selections.join(',');
const transport = global.fetch;
let requests = 0;
const limit = full ? 20 : 4;
let reserved = 0;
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
            body.max_tokens <= maxTokens &&
            init.body.length < 4096,
    );
    if (inject && target.startsWith(endpoints.silk + '/')) {
        injected = true;
        return new Response(null, { status: 429 });
    }
    const route = offerings
        .flatMap((o) => o.routes)
        .find(
            (r) =>
                r.model === body.model &&
                target.startsWith(endpoints[r.upstream] + '/'),
        );
    assert.ok(route);
    reserved +=
        (4096 * route.pricing.inputPerMillion +
            maxTokens * route.pricing.outputPerMillion) /
        1e6;
    assert.ok(
        ++requests <= limit && reserved <= 0.09,
        'Paid call limit reached',
    );
    const result = await transport(url, init);
    if (!result.ok) console.error('HTTP_FAILED', body.model, result.status);
    return result;
};
async function run() {
    let failures = 0;
    for (const model of selections) {
        if (full) maxTokens = model.startsWith('qwen4-') ? 1024 : 384;
        const candidates = offerings.find((o) => o.id === model).routes;
        for (const secondary of candidates.map((_, i) => i > 0)) {
            for (const clean of full ? [false, true] : [false]) {
                inject = secondary;
                injected = false;
                try {
                    attributes = {};
                    const start = Date.now();
                    const answer = await LLM.run({
                        byokConfig: { provider: 'kodus', apiKey: '', model },
                        runName: 'gatewaySmoke',
                        user: full
                            ? 'Inputs a and b are small integers. Only check the arithmetic operator. Respond with exactly OK if the function returns the sum, otherwise BUG. function add(a,b){return a' +
                              (clean ? '+' : '-') +
                              'b}'
                            : 'Review this diff. Reply with the one incorrect operator only.\n- function add(a,b){return a+b}\n+ function add(a,b){return a-b}',
                        maxOutputTokens: maxTokens,
                        timeoutMs: 30000,
                    });
                    const receipt = readReceipt(attributes.kodusReceipt, model);
                    assert.ok(receipt, 'Missing quote for ' + model);
                    const expected = offerings.find((o) => o.id === model)
                        .routes[inject ? 1 : 0];
                    assert.equal(receipt.upstream, expected.upstream);
                    assert.equal(receipt.fallback, inject);
                    assert.ok(!inject || injected);
                    const { input, output, cacheRead, cacheWrite } =
                        attributes.tu;
                    assert.ok(input > 0 && output > 0);
                    const cost = kodusUsageCostUsd(
                        { input, output, cacheRead, cacheWrite },
                        receipt.pricing,
                    );
                    const passed = full
                        ? (clean ? /^OK\b/i : /^BUG\b/i).test(answer.trim())
                        : answer.includes('-');
                    if (!passed) failures++;
                    console.log(
                        'SMOKE',
                        JSON.stringify({
                            model,
                            upstream: receipt.upstream,
                            forced429: inject,
                            input,
                            output,
                            cost,
                            elapsedMs: Date.now() - start,
                            effectiveTps: attributes.kodusOutputTokensPerSecond,
                            firstTokenMs: attributes.kodusFirstTokenMs ?? null,
                            clean,
                            passed,
                        }),
                    );
                } catch (error) {
                    failures++;
                    console.error(
                        'CASE_FAILED',
                        model,
                        secondary,
                        clean,
                        error.name,
                        error.statusCode,
                    );
                }
            }
        }
    }
    assert.equal(failures, 0, 'One or more live cases failed');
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
