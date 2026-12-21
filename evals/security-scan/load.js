#!/usr/bin/env node
// Load test: how many deep scans one Node process can run at once, and what
// each costs in memory and CPU once the process is not a whole worker.
// Production's SecurityScanEngine.run (scan-repo.js) on the linked fixture
// (linked/orders with linked/gateway), N scans started together in this one
// process, against a paced scripted model in its own process (load/model.js):
// no paid model, no key.
//
//   N=100 LATENCY_MS=4000 STEPS=12 node evals/security-scan/load.js
//
// Prints, every SAMPLE_S seconds: scans running and done, RSS and heap, CPU
// share of one core, event-loop delay p99, and the model's requests in flight.
// Ends with the peak of each and, per scan, (peak RSS - idle RSS) / N.
// The local sandbox runs grep and git in child processes; their memory is
// not in RSS here (the sandbox is out of the measurement on purpose).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { monitorEventLoopDelay } = require('perf_hooks');

const N = Number(process.env.N || 10);
const PORT = Number(process.env.PORT || 48200);
const SAMPLE_S = Number(process.env.SAMPLE_S || 5);
process.env.EVAL_FAKE_LLM_KEY ??= 'scripted-load-model';
process.env.EVAL_FAKE_LLM_URL = `http://127.0.0.1:${PORT}/v1`;
process.env.API_CRYPTO_KEY ??= '0'.repeat(64);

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

const mb = (b) => Math.round(b / 1048576);

async function modelStats() {
    try {
        return await (await fetch(`http://127.0.0.1:${PORT}/stats`)).json();
    } catch {
        return {};
    }
}

(async () => {
    const model = spawn(process.execPath, [path.join(__dirname, 'load/model.js')], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'inherit', 'inherit'] });
    await new Promise((r) => setTimeout(r, 1500));

    const route = orgRouteOrExit('eval-fake');
    const orders = read(path.join(HERE, 'orders'));
    const gateway = await inlineMirror(read(path.join(HERE, 'gateway')));
    const pricing = pricingResolver();

    // Idle: the engine's code loaded, nothing running.
    global.gc?.();
    const idle = process.memoryUsage();
    const loop = monitorEventLoopDelay({ resolution: 20 });
    loop.enable();
    const peak = { rss: idle.rss, heap: idle.heapUsed, cpu: 0, loopP99: 0, inFlight: 0 };
    let running = 0, done = 0, failed = 0;
    const errors = new Map();
    const t0 = Date.now();
    let lastCpu = process.cpuUsage(), lastAt = Date.now();

    const sampler = setInterval(async () => {
        const m = process.memoryUsage();
        const cpu = process.cpuUsage(lastCpu);
        const now = Date.now();
        const share = (cpu.user + cpu.system) / 1000 / (now - lastAt);
        lastCpu = process.cpuUsage(); lastAt = now;
        const p99 = loop.percentile(99) / 1e6;
        loop.reset();
        const s = await modelStats();
        peak.rss = Math.max(peak.rss, m.rss); peak.heap = Math.max(peak.heap, m.heapUsed);
        peak.cpu = Math.max(peak.cpu, share); peak.loopP99 = Math.max(peak.loopP99, p99);
        peak.inFlight = Math.max(peak.inFlight, s.inFlight ?? 0);
        console.log(`${Math.round((now - t0) / 1000)}s running=${running} done=${done} failed=${failed} rss=${mb(m.rss)}MB heap=${mb(m.heapUsed)}MB cpu=${(share * 100).toFixed(0)}% loopP99=${p99.toFixed(0)}ms model{inFlight=${s.inFlight} requests=${s.requests}}`);
    }, SAMPLE_S * 1000);

    const scans = Array.from({ length: N }, async () => {
        running++;
        try {
            await scanRepository({
                c: { id: 'acme/orders', files: orders },
                route,
                pricing,
                budgetUsd: 50,
                linked: [{ repo: 'acme/edge-gateway', ref: gateway.branch, url: gateway.cloneUrl, instructions: 'Edge gateway in front of this service' }],
            });
            done++;
        } catch (e) {
            failed++;
            const k = String(e?.message ?? e).slice(0, 160);
            errors.set(k, (errors.get(k) ?? 0) + 1);
        } finally {
            running--;
        }
    });
    await Promise.all(scans);
    clearInterval(sampler);
    const s = await modelStats();
    const minutes = (Date.now() - t0) / 60000;
    const summary = {
        n: N, done, failed, minutes: +minutes.toFixed(1),
        idleRssMB: mb(idle.rss), peakRssMB: mb(peak.rss), peakHeapMB: mb(peak.heap),
        perScanMB: +((peak.rss - idle.rss) / 1048576 / N).toFixed(1),
        peakCpuOfOneCore: +(peak.cpu * 100).toFixed(0), peakLoopP99ms: +peak.loopP99.toFixed(0),
        modelRequests: s.requests, modelPeakInFlight: s.maxInFlight,
        errors: Object.fromEntries(errors),
    };
    console.log(JSON.stringify(summary));
    if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify(summary, null, 2));
    model.kill();
    await gateway.cleanup?.();
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
