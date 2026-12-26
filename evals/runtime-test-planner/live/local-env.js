// The calls a Run makes on its two claims (EnvironmentRuntime: probe, exec,
// reset), answered by one docker compose project per side on this machine.
//
// It stands in for the cell so the live planner, its rehearsals on base and
// the replay of both sides run as production runs them. It is no sandbox: no
// gVisor, no egress proxy, no observer network log, no memory snapshot. What
// that changes for the measurement:
// - a probe goes to the target service's container address on the project's
//   own network, as the cell's observer sends it; the request log it returns
//   holds the probe's own request only (the cell's lists every request the
//   app saw);
// - a reset copies the data volumes back from the copy taken at the first
//   ready, then starts the project again (`data.reset: snapshot`, the cell's
//   fallback path), so each round starts from the same data;
// - no value is held for a given request (ProbeHold): a cell that cannot hold
//   keeps none, and the worker fills the captured values itself.
const { execFile } = require('child_process');

const BODY_MAX = 1_048_576; // ProbeResultSchema http.body
const OUT_MAX = 64 * 1024;
const PROBE_TIMEOUT_MS = 30_000;
/** The image both sides run on, as the Run pins one cell image for its two claims: replay refuses a step on any other. */
const PINNED_IMAGE_ID = 'local';

/**
 * The environment docker and git run with: only what finds the binaries, the
 * user's config and the daemon. Never the eval's own process.env: with
 * --load-env it holds the developer's .env (API_CLOUD_MODE, database URLs),
 * which compose would interpolate into the stack and change what boots.
 */
function childEnv(from = process.env) {
    const env = {};
    for (const [k, v] of Object.entries(from)) {
        if (v !== undefined && (['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'SSH_AUTH_SOCK'].includes(k) || k.startsWith('DOCKER_'))) env[k] = v;
    }
    return env;
}

/** Runs a command; never throws for a non-zero exit. */
function runCommand(file, args, { timeoutMs = 600_000, input, env = childEnv() } = {}) {
    return new Promise((resolve) => {
        const child = execFile(file, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env }, (error, stdout, stderr) => {
            resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr), timedOut: !!error?.killed });
        });
        if (input !== undefined) child.stdin.end(input);
    });
}

/** The route shape the cell's observer logs for a path (libs/runtime/entry-points/coverage.ts). */
let routeShapeOf = (p) => p.split('?')[0];
function useRouteShape(fn) {
    routeShapeOf = fn;
}

class LocalComposeEnv {
    /**
     * @param {{ base: Stack, pr: Stack }} sides  a Stack is { project, dir, files: string[], publicService }
     * @param {{ run?: typeof runCommand, fetch?: typeof fetch, log?: (line: string) => void }} [opts]
     */
    constructor(sides, opts = {}) {
        this.sides = sides;
        this.run = opts.run ?? runCommand;
        this.fetch = opts.fetch ?? fetch;
        this.log = opts.log ?? (() => {});
        this.addresses = new Map();
        /** Every probe either side was sent, in order: what scoring reads (signed in, probes sent). */
        this.sent = [];
        this.phase = 'plan';
    }

    stack(claimId) {
        const s = this.sides[claimId];
        if (!s) throw new Error(`no local side ${claimId}`);
        return s;
    }

    compose(s, ...args) {
        return ['compose', '-p', s.project, '--project-directory', s.dir, ...s.files.flatMap((f) => ['-f', f]), ...args];
    }

    async address(claimId, service) {
        const key = `${claimId}/${service}`;
        if (this.addresses.has(key)) return this.addresses.get(key);
        const s = this.stack(claimId);
        const id = (await this.run('docker', this.compose(s, 'ps', '-q', service))).stdout.trim().split('\n')[0];
        if (!id) return undefined;
        const ip = (await this.run('docker', ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', id])).stdout.trim().split(/\s+/)[0];
        if (ip) this.addresses.set(key, ip);
        return ip || undefined;
    }

    async probe(claimId, probe, stepId) {
        const spec = probe.spec;
        // Only http probes: sql and browser probes need the cell's observer.
        if (spec.kind !== 'http') return { code: 'transport_lost', stepId };
        const ip = await this.address(claimId, spec.target.service);
        const started = Date.now();
        const base = { stepId, executor: 'observer', imageId: PINNED_IMAGE_ID, vmHealth: 'ok' };
        // No answer at all (the service is gone or not listening): the observer's `lost`.
        if (!ip) return { ...base, requests: [], durationMs: 0, transport: 'lost' };
        let res;
        try {
            res = await this.fetch(`http://${ip}:${spec.target.port}${spec.path}`, {
                method: spec.method,
                headers: spec.headers ?? {},
                ...(spec.body !== undefined && spec.method !== 'GET' && spec.method !== 'HEAD' ? { body: spec.body } : {}),
                redirect: 'manual',
                signal: AbortSignal.timeout(spec.timeoutMs ?? PROBE_TIMEOUT_MS),
            });
        } catch (error) {
            this.sent.push({ side: claimId, phase: this.phase, method: spec.method, path: spec.path, transport: 'lost', why: error?.name === 'TimeoutError' ? 'timeout' : 'refused' });
            return { ...base, requests: [], durationMs: Date.now() - started, transport: 'lost' };
        }
        const text = await res.text();
        const headers = {};
        res.headers.forEach((v, k) => (headers[k] = v));
        this.sent.push({ side: claimId, phase: this.phase, method: spec.method, path: spec.path, status: res.status, body: text.slice(0, 2_000) });
        return {
            ...base,
            requests: [{ method: spec.method, route: routeShapeOf(spec.path), status: res.status }],
            durationMs: Date.now() - started,
            transport: 'ok',
            http: { status: res.status, headers, body: text.slice(0, BODY_MAX) },
        };
    }

    async exec(claimId, req) {
        const s = this.stack(claimId);
        const started = Date.now();
        const r = await this.run('docker', this.compose(s, 'exec', '-T', req.service ?? s.publicService, 'sh', '-c', req.command), { timeoutMs: req.timeoutMs });
        if (r.timedOut) return { code: 'timeout', afterMs: req.timeoutMs };
        return {
            stepId: req.stepId,
            exitCode: r.code,
            stdout: r.stdout.slice(0, OUT_MAX),
            stderr: r.stderr.slice(0, OUT_MAX),
            truncated: r.stdout.length > OUT_MAX || r.stderr.length > OUT_MAX,
            durationMs: Date.now() - started,
            transport: 'ok',
        };
    }

    /** The project's named volumes, sorted. */
    async volumes(s) {
        const out = await this.run('docker', ['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${s.project}`]);
        return out.stdout.split('\n').map((v) => v.trim()).filter(Boolean).sort();
    }

    async copyVolume(from, to, clear) {
        const sh = `${clear ? 'find /to -mindepth 1 -delete && ' : ''}cp -a /from/. /to/`;
        const r = await this.run('docker', ['run', '--rm', '-v', `${from}:/from:ro`, '-v', `${to}:/to`, 'busybox:stable', 'sh', '-c', sh]);
        if (r.code !== 0) throw new Error(`copying volume ${from} to ${to} failed: ${r.stderr.slice(-300)}`);
    }

    async up(s) {
        const r = await this.run('docker', this.compose(s, 'up', '-d', '--no-build', '--wait', '--wait-timeout', '1200'), { timeoutMs: 1_300_000 });
        if (r.code !== 0) throw new Error(`${s.project}: up --wait failed: ${r.stderr.slice(-600)}`);
    }

    /** At the first ready: a copy of each data volume, which every reset puts back. */
    async snapshot(claimId) {
        const s = this.stack(claimId);
        await this.run('docker', this.compose(s, 'stop'), { timeoutMs: 300_000 });
        s.snapshots = [];
        for (const v of await this.volumes(s)) {
            if (v.endsWith('-snap')) continue;
            await this.run('docker', ['volume', 'create', `${v}-snap`]);
            await this.copyVolume(v, `${v}-snap`, true);
            s.snapshots.push(v);
        }
        await this.up(s);
        this.forget(claimId);
    }

    async reset(claimId) {
        const s = this.stack(claimId);
        const started = Date.now();
        await this.run('docker', this.compose(s, 'stop'), { timeoutMs: 300_000 });
        for (const v of s.snapshots ?? []) await this.copyVolume(`${v}-snap`, v, true);
        await this.up(s);
        this.forget(claimId);
        this.log(`reset ${claimId} in ${Math.round((Date.now() - started) / 1000)} s`);
    }

    forget(claimId) {
        for (const k of [...this.addresses.keys()]) if (k.startsWith(`${claimId}/`)) this.addresses.delete(k);
    }

    async release() {}
}

module.exports = { LocalComposeEnv, PINNED_IMAGE_ID, runCommand, childEnv, useRouteShape };
