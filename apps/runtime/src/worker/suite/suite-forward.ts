import type { Claim } from '@libs/runtime/environment';
import { isEnvironmentFailure, LOCALHOST_FORWARD_PATH, type SpecResult } from '@libs/runtime/suite';

// The suite container answers localhost through a Node forwarder (libs/runtime/api/application/recipe-author/authored-dockerfile-e2e.ts
// `addLocalhostForward`): it listens on 127.0.0.1:<port> for each port the recipe exposes and pipes every connection to the
// service that owns it. It accepts the connection first and closes it when the service does not answer, so a service that
// is down shows in the runner as ECONNRESET on 127.0.0.1, spec after spec, at 0 ms. This file is the engine's side of that: which
// ports are forwarded, how to ask whether they answer, and when a red spec is that and no test of the customer's.

/** A forwarded port: the service that owns it (a name on the compose network) and the port. */
export interface ForwardTarget {
    service: string;
    port: number;
}

/** The suite's own service, which the forwarder leaves out (it is the container the ports are forwarded into). */
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** The ports the forwarder listens on for `expose`: the suite service left out, each port once (the first service listed keeps it), as `addLocalhostForward` writes them. */
export function forwardTargetsOf(expose: Claim['manifest']['expose'], suiteService: string | undefined): ForwardTarget[] {
    if (suiteService === undefined) return [];
    const seen = new Set<number>();
    const out: ForwardTarget[] = [];
    for (const e of expose) {
        if (e.service === suiteService || seen.has(e.port) || !SERVICE_NAME.test(e.service)) continue;
        seen.add(e.port);
        out.push({ service: e.service, port: e.port });
    }
    return out;
}

/**
 * Run in the suite container with each `service:port`. Where Kodus's forwarder is installed it connects to 127.0.0.1:<port> (the
 * forwarder) and then to the service itself (what the forwarder pipes to), since the forwarder accepts even when the service is
 * down. Where it is not installed (a recipe whose suite service forwards its own ports, for instance with socat) it never touches
 * 127.0.0.1, which only forwards the ports that recipe chose, and asks the service directly. It prints `down <where>` for each
 * connection that is not accepted within 3 s. The first line is `mode forwarder|direct`. With `gate` first (not `--gate`: node would read it as its own option) (the pre-shard gate) a
 * container without the forwarder probes nothing: a service may bind a port only inside its own container, so the ports no test
 * reaches on localhost must not gate the shard. Always exits 0: the caller reads the lines.
 * (dev 2026-11-30: probing 127.0.0.1 there left every spec of a baseline `infra` on 4400 and 5432, which no test reaches on localhost;
 * probing nothing instead let the app's emulators die mid-suite with the specs counted as test failures.)
 */
const PROBE_SCRIPT = String.raw`const net = require('net');
const forwarder = require('fs').existsSync(${JSON.stringify(LOCALHOST_FORWARD_PATH)});
const args = process.argv.slice(1);
const gate = args[0] === 'gate';
if (gate) args.shift();
console.log('mode ' + (forwarder ? 'forwarder' : 'direct'));
if (gate && !forwarder) process.exit(0);
const check = (host, port) => new Promise((resolve) => {
  const s = net.connect({ host, port });
  const done = (ok) => { s.destroy(); resolve(ok); };
  s.setTimeout(3000, () => done(false));
  s.on('connect', () => done(true));
  s.on('error', () => done(false));
});
Promise.all(args.map(async (arg) => {
  const at = arg.lastIndexOf(':');
  const host = arg.slice(0, at);
  const port = Number(arg.slice(at + 1));
  if (forwarder && !(await check('127.0.0.1', port))) return 'down 127.0.0.1:' + port;
  if (!(await check(host, port))) return 'down ' + arg;
  return '';
})).then((lines) => { for (const l of lines) if (l) console.log(l); process.exit(0); });`;

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The command that probes `targets` from the suite container. */
export function probeCommand(targets: readonly ForwardTarget[], o: { gate?: boolean } = {}): string {
    return `node -e ${quote(PROBE_SCRIPT)} ${o.gate ? 'gate ' : ''}${targets.map((t) => `${t.service}:${t.port}`).join(' ')}`;
}

/** True when the probe ran in a container without Kodus's forwarder (absent line: the forwarder is taken to be there, as before). */
export const directModeOf = (stdout: string): boolean => stdout.split('\n').some((l) => l.trim() === 'mode direct');

/** The ports a spec's failed tests tried on this host (127.0.0.1, localhost, [::1]), from the errors `isForwardReset` matched. */
export function loopbackPortsOf(r: SpecResult): number[] {
    const ports = new Set<number>();
    for (const t of r.tests) {
        if (t.status !== 'failed') continue;
        const error = [...t.attempts].reverse().find((a) => a.status === 'failed')?.error ?? '';
        for (const m of error.matchAll(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/g)) ports.add(Number(m[1]));
    }
    return [...ports];
}

/** The cause stored with the specs a dead workload service left: infrastructure, with the service and the reason the cell read. */
export const SERVICE_DIED_PREFIX = 'service_died';

/**
 * A service the cell reported dead after the claim was ready (its `workload_state` rows, signature `<service>:<oom_killed|exited>:<exit>:<restarts>`
 * and a one-line message with the limit and how the kill was confirmed). The cgroup rows (`cgroup:oom_kill:N`) say the kernel killed something
 * in the claim, not which service, so they never name one. An OOM kill wins over a plain exit. Undefined when no row says a service died.
 */
export function serviceDeathOf(rows: readonly { signature: string; message: string }[]): string | undefined {
    const deaths = rows.flatMap((r) => {
        const m = /^([A-Za-z0-9._-]+):(oom_killed|exited):(\d+):\d+$/.exec(r.signature);
        return m ? [{ service: m[1]!, oom: m[2] === 'oom_killed', exitCode: m[3]!, message: r.message }] : [];
    });
    const d = deaths.find((x) => x.oom) ?? deaths[0];
    if (!d) return undefined;
    const detail = d.message.replace(/\s+/g, ' ').trim().slice(0, 240);
    return `${SERVICE_DIED_PREFIX}: ${d.service} ${d.oom ? 'was killed for memory' : 'exited'} (exit ${d.exitCode})${detail ? `: ${detail}` : ''}`;
}

/** True when a `service_died` cause says the kernel killed the service for memory: the same machine size would kill it again. */
export const isMemoryDeath = (cause: string): boolean => /^service_died: \S+ was killed for memory /.test(cause);

/** The targets the probe reported as not answering (`127.0.0.1:<port>` or `<service>:<port>`). */
export function downTargetsOf(stdout: string): string[] {
    return stdout.split('\n').flatMap((l) => (l.startsWith('down ') ? [l.slice(5).trim()] : []));
}

/** The cause stored with every spec a dead forward left unrun: an infrastructure signature, never a test's own error. */
export const FORWARD_DOWN_PREFIX = 'forward_down';
export const forwardDownCause = (down: readonly string[]): string => `${FORWARD_DOWN_PREFIX}: ${down.join(', ')} did not answer from the suite container`;

/**
 * A spec whose every failed test failed on a request to a service on this host (127.0.0.1, localhost, [::1]) that was reset, refused,
 * timed out or never answered: what a dead forward looks like. It is the same matcher fail fast uses (`isEnvironmentFailure`, one
 * definition in libs/runtime/suite/order.ts), so the `environment_down` stop and the forward probe can never disagree about a message.
 * It is only a suspicion (a test can reset its own connection): the engine probes the forwarded ports before it believes it.
 */
export const isForwardReset = (r: SpecResult): boolean => isEnvironmentFailure(r);

/** The services a probe's down lines name: `<service>:<port>` as is, `127.0.0.1:<port>` as the service that owns the port. Each once. */
export function downServicesOf(down: readonly string[], targets: readonly ForwardTarget[]): string[] {
    const out = new Set<string>();
    for (const d of down) {
        const at = d.lastIndexOf(':');
        const host = d.slice(0, at);
        const port = Number(d.slice(at + 1));
        const owner = host === '127.0.0.1' ? targets.find((t) => t.port === port)?.service : targets.find((t) => t.service === host && t.port === port)?.service;
        if (owner) out.add(owner);
    }
    return [...out];
}

// ---- what a confirmed-down service says about itself

/**
 * One read-only command run in the down service's container: cgroup v2 memory facts and the five biggest processes by RSS (pid,
 * rss in KiB, elapsed time, command name). Nothing else is printed: no command lines, no environment, no file contents.
 *
 * It degrades field by field and always ends with status 0: a slim image has no `ps` (procps), gVisor's cgroup files may be
 * missing and `grep` exits 1 on no match, and any of those used to turn the whole read into `exit_nonzero`. The processes are
 * read from /proc (comm, VmRSS, start time), which needs only `sh`, `cat`, `grep`, `tr`, `cut`, `sort` and `head`.
 */
export const DIAGNOSTICS_COMMAND = [
    'echo "current $(cat /sys/fs/cgroup/memory.current 2>/dev/null)"',
    'echo "max $(cat /sys/fs/cgroup/memory.max 2>/dev/null)"',
    "(grep -E '^(oom|oom_kill) [0-9]+$' /sys/fs/cgroup/memory.events 2>/dev/null || true)",
    'up=$(cut -d. -f1 /proc/uptime 2>/dev/null | tr -dc 0-9)',
    'for d in /proc/[0-9]*; do p=${d#/proc/}; c=$(cat $d/comm 2>/dev/null) || continue; ' +
        'r=$(grep VmRSS $d/status 2>/dev/null | tr -dc 0-9); st=$(cut -d" " -f22 $d/stat 2>/dev/null | tr -dc 0-9); ' +
        'e=0; if [ -n "$st" ] && [ -n "$up" ]; then e=$((up - st / 100)); fi; if [ "$e" -lt 0 ]; then e=0; fi; ' +
        'printf "proc %s %s %d:%02d:%02d %s\\n" "$p" "${r:-0}" $((e / 3600)) $((e % 3600 / 60)) $((e % 60)) "$c"; done 2>/dev/null | sort -k3 -n -r 2>/dev/null | head -n 5',
    'true',
].join('; ');

/**
 * What the cell's exec wrapper prepends to the stderr of an exec that never entered the container because it had exited (or
 * was restarting, or removed): `container_exited status=exited exit_code=137 oom_killed=true restarts=2`, or `container_gone`.
 * Returned as a cause line, or undefined when the exec did enter the container.
 */
export function containerExitedCause(stderr: string): string | undefined {
    const first = stderr.split('\n', 1)[0].trim();
    if (first === 'container_gone') return 'container_gone: the container no longer exists';
    const m = /^container_exited status=([a-z]{1,16}) exit_code=(-?\d{1,4}) oom_killed=(true|false) restarts=(\d{1,6})$/.exec(first);
    return m ? `container_exited: status ${m[1]}, exit code ${m[2]}, oom killed ${m[3]}, ${m[4]} restarts` : undefined;
}

export interface ServiceProcess {
    pid: number;
    rssKb: number;
    elapsedSec: number;
    name: string;
}

/** What the bounded diagnostics of a down service recorded: numbers and process names only. */
export interface ServiceDiagnostics {
    service: string;
    /** The claim it was read in: a replayed write finds its own record. */
    claimId?: string;
    /** Bytes in use / the cgroup's limit (null: no limit, `max`). Absent: not readable. */
    memoryCurrent?: number;
    memoryMax?: number | null;
    oom?: number;
    oomKill?: number;
    top: ServiceProcess[];
    /** The read did not happen: why, in one word (`no_answer`, `container_exited`, `exit_nonzero`, `error`). Present means every number above is absent. */
    unreadable?: string;
    /** What the cell reported of the claim's workload (`signature: one-line message`, e.g. `app:oom_killed:137:2: ...`): the cause when the read above cannot say. Never log text. */
    cause?: string[];
    /** The entry is the cell's own report of the workload attached at the shard's end (an OOM kill, an exit), not a service the probe found not answering. */
    reported?: true;
}

/** `[[dd-]hh:]mm:ss` as seconds. */
function elapsedOf(s: string): number {
    const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s);
    if (!m) return 0;
    return Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

/** Parses the command's output; lines it does not recognise are dropped, and the process name keeps only plain characters. */
export function parseServiceDiagnostics(service: string, stdout: string): ServiceDiagnostics {
    const d: ServiceDiagnostics = { service, top: [] };
    for (const line of stdout.split('\n')) {
        const t = line.trim();
        let m: RegExpExecArray | null;
        if ((m = /^current (\d+)$/.exec(t))) d.memoryCurrent = Number(m[1]);
        else if ((m = /^max (\d+|max)$/.exec(t))) d.memoryMax = m[1] === 'max' ? null : Number(m[1]);
        else if ((m = /^oom (\d+)$/.exec(t))) d.oom = Number(m[1]);
        else if ((m = /^oom_kill (\d+)$/.exec(t))) d.oomKill = Number(m[1]);
        else if ((m = /^proc\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)/.exec(t)) && d.top.length < 5) d.top.push({ pid: Number(m[1]), rssKb: Number(m[2]), elapsedSec: elapsedOf(m[3]), name: m[4].replace(/[^A-Za-z0-9_.+-]/g, '').slice(0, 32) });
    }
    return d;
}
