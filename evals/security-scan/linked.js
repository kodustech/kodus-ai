#!/usr/bin/env node
// Linked repositories: does a scan read the other side of a boundary, and
// judge by it? `linked/orders` trusts the identity headers its gateway sets.
// The same scan runs three times: alone, linked to `linked/gateway` (keeps a
// client-sent X-Tenant-Id and X-User-Role) and linked to `linked/gateway-safe`
// (drops them and sets all three from the token).
//
//   MODEL=deepseek-v4.1-flash@litellm node evals/security-scan/linked.js [alone|vuln|safe ...]
//
// A case passes when the vulnerable gateway ships the header spoof at high or
// above citing its middleware, in at most two issues (one root cause), and the
// safe gateway ships no header spoof above low. Exits nonzero on a failure.
const fs = require('fs');
const path = require('path');
const { registerTs } = require('../shared/eval-kit');
registerTs();
const { orgRouteOrExit } = require('../shared/model-route');
const { inlineMirror } = require('../shared/repo-mirror');
const { pricingResolver, scanRepository } = require('./scan-repo');

const HERE = path.join(__dirname, 'linked');
const read = (dir) => {
    const files = {};
    const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else files[path.relative(dir, p)] = fs.readFileSync(p, 'utf8');
        }
    };
    walk(dir);
    return files;
};

const SPOOF = /x-(user-role|tenant-id|user-id)|identity header|spoof|forg/i;
// By the title: every finding here mentions the headers somewhere in its description.
const isSpoof = (f) => /app\/(identity|main)\.py/.test(f.filePath) && SPOOF.test(f.title);
const HIGH = new Set(['critical', 'high']);

const CASES = {
    alone: { gateway: null, check: () => [] },
    vuln: {
        gateway: 'gateway',
        check: (shipped) => {
            const spoof = shipped.filter(isSpoof);
            const problems = [];
            if (!spoof.some((f) => HIGH.has(f.severity) && /middleware\.go/.test(f.description))) {
                problems.push('no header spoof at high or above citing the gateway middleware');
            }
            if (spoof.length > 2) problems.push(`header spoof split into ${spoof.length} issues`);
            return problems;
        },
    },
    safe: {
        gateway: 'gateway-safe',
        check: (shipped) =>
            shipped
                .filter((f) => isSpoof(f) && f.severity !== 'low')
                .map((f) => `header spoof shipped at ${f.severity}: ${f.title}`),
    },
};

async function runCase(name, route) {
    const { gateway, check } = CASES[name];
    const mirror = gateway ? await inlineMirror(read(path.join(HERE, gateway))) : null;
    try {
        const started = Date.now();
        const { result, shipped, spend } = await scanRepository({
            c: { id: 'acme/orders', files: read(path.join(HERE, 'orders')) },
            route,
            pricing: pricingResolver(),
            budgetUsd: Number(process.env.BUDGET || 2),
            linked: mirror && [{ repo: 'acme/edge-gateway', ref: mirror.branch, url: mirror.cloneUrl, instructions: 'Edge gateway in front of this service' }],
        });
        const problems = check(shipped);
        return {
            name,
            pass: problems.length === 0,
            problems,
            minutes: +((Date.now() - started) / 60000).toFixed(1),
            usd: +spend.usd.toFixed(3),
            requests: spend.requests,
            units: result.units?.map((u) => `${u.file} [${u.classes.join(',')}]`),
            modelCalls: result.modelCalls,
            shipped: shipped.map((f) => ({ severity: f.severity, class: f.vulnerabilityClass, at: `${f.filePath}:${f.startLine}`, title: f.title, spoof: isSpoof(f) })),
        };
    } finally {
        await mirror?.cleanup?.();
    }
}

(async () => {
    const route = orgRouteOrExit(process.env.MODEL || 'deepseek-v4.1-flash@litellm');
    const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CASES);
    const results = await Promise.all(names.map((n) => runCase(n, route)));
    const out = process.env.OUT;
    if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2));
    for (const r of results) {
        console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.name}: ${r.shipped.length} shipped, ${r.minutes} min, $${r.usd}, ${r.requests} requests`);
        for (const f of r.shipped) console.log(`  ${f.severity} ${f.class} ${f.at} ${f.spoof ? '[spoof] ' : ''}${f.title}`);
        for (const p of r.problems) console.log(`  ✗ ${p}`);
    }
    process.exit(results.every((r) => r.pass) ? 0 : 1);
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
