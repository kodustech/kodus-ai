import type { Claim } from '@libs/runtime/environment';
import { LOCALHOST_FORWARD_PATH, type SpecResult } from '@libs/runtime/suite';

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
 * Run in the suite container with each `service:port`: connects to 127.0.0.1:<port> (the forwarder) and to the service itself
 * (what the forwarder pipes to), and prints `down <where>` for each that does not accept within 3 s. The forwarder accepts
 * even when the service is down, so the service is asked directly. A container without Kodus's forwarder prints nothing: its
 * suite service answers localhost its own way (dev 2026-11-30: a recipe whose runner forwards four ports with socat had every
 * spec of a baseline left `infra` because 4400 and 5432, which no test reaches on localhost, did not answer there). Always
 * exits 0: the caller reads the lines.
 */
const PROBE_SCRIPT = String.raw`const net = require('net');
if (!require('fs').existsSync(${JSON.stringify(LOCALHOST_FORWARD_PATH)})) process.exit(0);
const check = (host, port) => new Promise((resolve) => {
  const s = net.connect({ host, port });
  const done = (ok) => { s.destroy(); resolve(ok); };
  s.setTimeout(3000, () => done(false));
  s.on('connect', () => done(true));
  s.on('error', () => done(false));
});
Promise.all(process.argv.slice(1).map(async (arg) => {
  const at = arg.lastIndexOf(':');
  const host = arg.slice(0, at);
  const port = Number(arg.slice(at + 1));
  if (!(await check('127.0.0.1', port))) return 'down 127.0.0.1:' + port;
  if (!(await check(host, port))) return 'down ' + arg;
  return '';
})).then((lines) => { for (const l of lines) if (l) console.log(l); process.exit(0); });`;

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The command that probes `targets` from the suite container. */
export function probeCommand(targets: readonly ForwardTarget[]): string {
    return `node -e ${quote(PROBE_SCRIPT)} ${targets.map((t) => `${t.service}:${t.port}`).join(' ')}`;
}

/** The targets the probe reported as not answering (`127.0.0.1:<port>` or `<service>:<port>`). */
export function downTargetsOf(stdout: string): string[] {
    return stdout.split('\n').flatMap((l) => (l.startsWith('down ') ? [l.slice(5).trim()] : []));
}

/** The cause stored with every spec a dead forward left unrun: an infrastructure signature, never a test's own error. */
export const FORWARD_DOWN_PREFIX = 'forward_down';
export const forwardDownCause = (down: readonly string[]): string => `${FORWARD_DOWN_PREFIX}: ${down.join(', ')} did not answer from the suite container`;

const LOOPBACK_REQUEST = /failed trying to load:\s*https?:\/\/127\.0\.0\.1:\d+/;
const RESET = /\b(?:ECONNRESET|ECONNREFUSED|socket hang up)\b/;

/**
 * A spec whose every failed test failed on a request to 127.0.0.1 that was reset or refused: what a dead forward looks like.
 * It is only a suspicion (a test can reset its own connection): the engine probes the forwarded ports before it believes it.
 */
export function isForwardReset(r: SpecResult): boolean {
    const failed = r.tests.filter((t) => t.status === 'failed');
    if (r.status !== 'failed' || failed.length === 0) return false;
    return failed.every((t) => {
        const error = [...t.attempts].reverse().find((a) => a.status === 'failed')?.error ?? '';
        return LOOPBACK_REQUEST.test(error) && RESET.test(error);
    });
}
