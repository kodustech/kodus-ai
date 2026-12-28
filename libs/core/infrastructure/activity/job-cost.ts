import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';

/**
 * What one workflow job used, added up while it runs and written as one log
 * line when it ends: time per stage, sandbox time (held and running a
 * command), model tokens by who pays for them, outbound HTTP calls. Without
 * it the cost of a PR can only be shared out from totals.
 *
 * Code reaches the ledger of its own job through AsyncLocalStorage; outside a
 * job (startup, crons) every call is a no-op. CPU is not here: jobs share one
 * thread, so it is reported per process (EventLoopMonitor).
 */

/**
 * `byok`: the customer's own key. `kodus_credits`: Kodus's key, debited from
 * the customer's credits. `system`: the deployment's default key.
 */
export type UsagePayer = 'byok' | 'kodus_credits' | 'system';

export interface JobTokens {
    requests: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
}

/**
 * One lease of a sandbox. The lease manager keeps writing to it until the
 * release, so the ledger holds it by reference and reads it at the end.
 */
export interface SandboxHold {
    type: string;
    consumer: string;
    /** False when the job joined a sandbox another one had created. */
    created: boolean;
    acquireMs: number;
    acquiredAt: Date;
    releasedAt?: Date;
    /** When the sandbox stops, set by the release that left it unheld. */
    stopAt?: Date;
    /** Commands running now, since when, and the time already spent in them. */
    busy: { running: number; since: number; ms: number; commands: number };
}

export interface JobCostReport {
    outcome: 'ok' | 'error';
    errorName?: string;
    durationMs: number;
    /** Earlier attempts of this job, from its row. */
    retryCount?: number;
    /** From the job's creation to this run, earlier attempts included. */
    sinceCreatedMs?: number;
    stagesMs?: Record<string, number>;
    sandboxes?: {
        type: string;
        consumer: string;
        created: boolean;
        acquireMs: number;
        heldMs: number;
        /** Time with at least one command running (parallel ones count once). */
        busyMs: number;
        commands: number;
        /** What it still runs after the release; absent when someone holds it. */
        idleMs?: number;
        /** The job ended before the release: `heldMs` stops at the job's end. */
        open?: boolean;
    }[];
    tokens?: Partial<Record<UsagePayer, JobTokens>>;
    httpCalls?: Record<string, number>;
}

interface Ledger {
    startedAt: number;
    retryCount?: number;
    createdAt?: number;
    stagesMs: Map<string, number>;
    sandboxes: SandboxHold[];
    tokens: Map<UsagePayer, JobTokens>;
    httpCalls: Map<string, number>;
}

const als = new AsyncLocalStorage<Ledger>();

/** Runs a job and hands its report to `emit` once it settles, failed or not. */
export async function runWithJobCost<T>(
    fn: () => Promise<T>,
    emit: (report: JobCostReport) => void,
): Promise<T> {
    countHttpCalls();
    const ledger: Ledger = {
        startedAt: Date.now(),
        stagesMs: new Map(),
        sandboxes: [],
        tokens: new Map(),
        httpCalls: new Map(),
    };
    let failure: { error: unknown } | undefined;
    try {
        return await als.run(ledger, fn);
    } catch (error) {
        failure = { error };
        throw error;
    } finally {
        try {
            emit(report(ledger, failure));
        } catch {
            // observability must never break a job
        }
    }
}

export function recordJobRow(row: {
    retryCount?: number;
    createdAt?: Date | string;
}): void {
    const ledger = als.getStore();
    if (!ledger) return;
    ledger.retryCount = row.retryCount;
    const createdAt = row.createdAt ? new Date(row.createdAt).getTime() : NaN;
    if (Number.isFinite(createdAt)) ledger.createdAt = createdAt;
}

export function recordStage(stage: string, ms: number): void {
    const stages = als.getStore()?.stagesMs;
    stages?.set(stage, (stages.get(stage) ?? 0) + ms);
}

export function recordSandboxHold(hold: SandboxHold): void {
    als.getStore()?.sandboxes.push(hold);
}

export function recordTokens(
    payer: UsagePayer,
    usage: {
        inputTokens?: number;
        outputTokens?: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        reasoningTokens?: number;
    },
): void {
    const tokens = als.getStore()?.tokens;
    if (!tokens) return;
    const sum = tokens.get(payer) ?? {
        requests: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
    };
    sum.requests += 1;
    sum.input += usage.inputTokens ?? 0;
    sum.output += usage.outputTokens ?? 0;
    sum.cacheRead += usage.cacheReadTokens ?? 0;
    sum.cacheWrite += usage.cacheWriteTokens ?? 0;
    sum.reasoning += usage.reasoningTokens ?? 0;
    tokens.set(payer, sum);
}

export function commandStarted(hold: SandboxHold): void {
    if (hold.busy.running++ === 0) hold.busy.since = Date.now();
    hold.busy.commands++;
}

export function commandSettled(hold: SandboxHold): void {
    if (--hold.busy.running === 0) hold.busy.ms += Date.now() - hold.busy.since;
}

function report(ledger: Ledger, failure?: { error: unknown }): JobCostReport {
    const now = Date.now();
    const error = failure?.error;
    return {
        outcome: failure ? 'error' : 'ok',
        ...(failure && {
            errorName: error instanceof Error ? error.name : typeof error,
        }),
        durationMs: now - ledger.startedAt,
        ...(ledger.retryCount !== undefined && {
            retryCount: ledger.retryCount,
        }),
        ...(ledger.createdAt !== undefined && {
            sinceCreatedMs: Math.max(0, ledger.startedAt - ledger.createdAt),
        }),
        // Most jobs are webhooks that use none of these: left out, not zero.
        ...(ledger.stagesMs.size && {
            stagesMs: Object.fromEntries(ledger.stagesMs),
        }),
        ...(ledger.sandboxes.length && {
            sandboxes: ledger.sandboxes.map((hold) => reportHold(hold, now)),
        }),
        ...(ledger.tokens.size && {
            tokens: Object.fromEntries(ledger.tokens),
        }),
        ...(ledger.httpCalls.size && {
            httpCalls: Object.fromEntries(ledger.httpCalls),
        }),
    };
}

function reportHold(hold: SandboxHold, now: number) {
    const { type, consumer, created, acquireMs, busy } = hold;
    const until = hold.releasedAt?.getTime() ?? now;
    return {
        type,
        consumer,
        created,
        acquireMs,
        heldMs: until - hold.acquiredAt.getTime(),
        busyMs: busy.ms + (busy.running > 0 ? now - busy.since : 0),
        commands: busy.commands,
        ...(hold.releasedAt &&
            hold.stopAt && {
                idleMs: Math.max(0, hold.stopAt.getTime() - until),
            }),
        ...(!hold.releasedAt && { open: true }),
    };
}

const HOSTS: [RegExp, string][] = [
    [/(^|\.)(github\.com|ghe\.com)$/, 'github'],
    [/(^|\.)gitlab\.com$/, 'gitlab'],
    [/(^|\.)bitbucket\.org$/, 'bitbucket'],
    [/(^|\.)(dev\.azure\.com|visualstudio\.com)$/, 'azure_devops'],
    [/(^|\.)e2b\.(app|dev)$/, 'e2b'],
];

/**
 * A public service by name, everything else as `other`: a customer's own host
 * (a self-managed Git server, a model gateway) is never written.
 */
function service(host: string): string {
    return HOSTS.find(([pattern]) => pattern.test(host))?.[1] ?? 'other';
}

function countCall(host: string | undefined): void {
    const calls = als.getStore()?.httpCalls;
    if (!calls || !host) return;
    const name = service(host.toLowerCase());
    calls.set(name, (calls.get(name) ?? 0) + 1);
}

let counting = false;

/**
 * Counts every request where Node announces it, so no client (Octokit, axios,
 * fetch) has to be wrapped. A client that queues requests of several jobs and
 * sends them from one of them counts them on that job: totals stay right.
 */
function countHttpCalls(): void {
    if (counting) return;
    counting = true;
    // A throwing subscriber surfaces as an uncaught exception: never throw.
    subscribe('undici:request:create', (message) => {
        try {
            const { request } = message as { request: { origin?: string } };
            countCall(new URL(String(request.origin)).hostname);
        } catch {
            // an unreadable origin is not counted
        }
    });
    subscribe('http.client.request.start', (message) => {
        const { request } = message as { request?: { host?: string } };
        countCall(request?.host);
    });
}
