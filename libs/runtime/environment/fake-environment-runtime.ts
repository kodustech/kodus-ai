import { createHash } from 'node:crypto';

import { routeShapeOf } from '@libs/runtime/entry-points/coverage';
import { isWarmupProbe, type Probe } from '@libs/runtime/probe';
import type { EvidenceRequest } from '@libs/runtime/protocol';
import { type CellIsolation, isolationSatisfies } from '@libs/runtime/contracts/isolation';

import {
    AcquireRequest,
    Blocked,
    Claim,
    EnvError,
    EnvironmentHealth,
    EnvironmentRuntime,
    ExecRequest,
    ProbeOutcome,
    HARD_EXPIRY_MINUTES,
    LEASE_TTL_MINUTES,
    StepResult,
    UploadRequest,
} from './environment-runtime';
import { environmentHealthOf, type EnvironmentHealthInput } from './environment-health';
import { isolationUnavailable } from './isolation-blocker';

/**
 * What one side of a heavy demo app does with time and failure. Every field absent keeps the instant app the fake
 * has always been; the delays go through the fake's `wait` (a test passes a fake-timer sleep).
 */
export interface FakeSideTiming {
    /** acquire answers its claim this long after it was asked: the app's boot. */
    bootMs?: number;
    /** machine.reset takes this long: the project down and up again. */
    resetMs?: number;
    /** After each reset completes, every probe answers `notReadyAs` for this long: the app listening again. */
    readyAfterMs?: number;
    /** What a probe gets before the app is ready: a 503 (the default) or no answer at all. */
    notReadyAs?: 503 | 'unreachable';
    /** After the reset of round `afterRound` the app is gone: it exited with a code and a log tail, or answers nothing. */
    failAfterReset?: { afterRound: number; exit: { code: 137 | 1; logTail: string[] } } | 'unreachable';
}

export interface FakeEnvironment {
    imageId: string;
    expose: Claim['manifest']['expose'];
    blockers?: Blocked['blockers'];
    /** Probe answers by side; a function lets a test vary by round. */
    probes?: Record<string, Partial<Record<'base' | 'pr', (round: number) => Partial<ProbeOutcome>>>>;
    exec?: (command: string) => Partial<StepResult>;
    /** What the fake cell runs claims under; absent: 'sandboxed-container' (gVisor). */
    cellIsolation?: CellIsolation;
    /** Time and failure knobs by side; absent: instant and always up. */
    timing?: Partial<Record<'base' | 'pr', FakeSideTiming>>;
}

/** In-memory driver for tests: no cloud, no network, deterministic clock. */
export class FakeEnvironmentRuntime implements EnvironmentRuntime {
    private readonly claims = new Map<string, { req: AcquireRequest; claim: Claim; rounds: number; released: boolean; resetCount: number; notReadyUntil: number }>();
    private readonly byKey = new Map<string, string>();
    private seq = 0;
    readonly resets: string[] = [];
    /** The round snapshot each reset named (undefined: a compose reset), in the order of resets. */
    readonly resetRounds: Array<string | undefined> = [];
    /** The round snapshots taken, by claim. */
    readonly rounds = new Map<string, string>();
    /** Every upload a live claim took, in order. */
    readonly uploads: Array<{ claimId: string } & UploadRequest> = [];
    /** Each acquire this fake answered with a claim or a blocker, by org and environment: what status reads. */
    private readonly boots = new Map<string, Array<{ at: string; outcome: 'ready' | 'failed'; ms: number; signature?: string; kind?: string }>>();

    constructor(
        private readonly envs: Record<string, FakeEnvironment>,
        private readonly now: () => Date = () => new Date('2026-10-29T12:00:00Z'),
        /** How the timing knobs pass time; only called for a positive delay. */
        private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    ) {}

    private timingOf(env: FakeEnvironment | undefined, side: string | undefined): FakeSideTiming {
        return env?.timing?.[side === 'pr' ? 'pr' : 'base'] ?? {};
    }

    async acquire(req: AcquireRequest): Promise<Claim | Blocked> {
        const existing = this.byKey.get(req.idempotencyKey);
        if (existing) return this.claims.get(existing)!.claim;
        const r = await this.boot(req);
        const key = `${req.organizationId}\u0000${req.environmentId}`;
        const at = this.now().toISOString();
        const b = 'blockers' in r ? r.blockers[0] : undefined;
        this.boots.set(key, [...(this.boots.get(key) ?? []), b ? { at, outcome: 'failed', ms: 0, signature: b.signature, kind: b.kind } : { at, outcome: 'ready', ms: 0 }]);
        return r;
    }

    private async boot(req: AcquireRequest): Promise<Claim | Blocked> {

        const env = this.envs[req.environmentId];
        if (!env) {
            return { status: 'blocked', blockers: [{ kind: 'platform', signature: 'unknown-environment', message: req.environmentId }] };
        }
        if (!isolationSatisfies(env.cellIsolation ?? 'sandboxed-container', req.isolation)) return isolationUnavailable(req.isolation ?? 'any', 'the fake cell');
        if (env.blockers?.length) return { status: 'blocked', blockers: env.blockers };
        if (req.imageId && req.imageId !== env.imageId) {
            return { status: 'blocked', blockers: [{ kind: 'recipe_outdated', signature: 'image-mismatch', message: req.imageId }] };
        }

        // The lease runs from the ask, as the hub's does; the boot knob only delays the answer.
        const at = this.now().getTime();
        const bootMs = this.timingOf(env, req.ref.side).bootMs ?? 0;
        if (bootMs > 0) await this.wait(bootMs);
        const claimId = `claim-${++this.seq}`;
        const claim: Claim = {
            claimId,
            cellId: 'fake-cell',
            cellOwner: 'kodus',
            // As the hub: a Run's claim carries the drawn identity its cell set (S-36).
            ...(req.consumer === 'runtime' && req.identity ? { identity: req.identity } : {}),
            leaseExpiresAt: new Date(at + LEASE_TTL_MINUTES[req.consumer] * 60_000).toISOString(),
            hardExpiresAt: new Date(at + HARD_EXPIRY_MINUTES[req.consumer] * 60_000).toISOString(),
            observer: { id: `${claimId}-observer`, state: 'ready' },
            manifest: { services: env.expose.map((e) => ({ name: e.service, health: 'ok' })), expose: env.expose, imageId: env.imageId, seedSha: 'seed-1' },
        };
        this.claims.set(claimId, { req, claim, rounds: 0, released: false, resetCount: 0, notReadyUntil: 0 });
        this.byKey.set(req.idempotencyKey, claimId);
        return claim;
    }

    private live(claimId: string) {
        const c = this.claims.get(claimId);
        if (!c || c.released || this.now().getTime() > Date.parse(c.claim.hardExpiresAt)) return undefined;
        return c;
    }

    /** Captures nothing: a cell without the evidence features, so every block reads "not captured". */
    async probe(claimId: string, probe: Probe, stepId: string, evidence?: EvidenceRequest): Promise<ProbeOutcome | EnvError> {
        const c = this.live(claimId);
        if (!c) return { code: 'lease_expired' };
        // As a cell does: no page opens for a step that does not ask for the browser capture.
        if (probe.spec.kind === 'browser' && !evidence?.capture.includes('browser')) return { code: 'transport_lost', stepId, browserRefusal: 'runner_unavailable' };
        if (probe.spec.kind === 'shell') {
            throw new Error('shell probes run inside the VM through exec, never on the observer');
        }
        // A warm-up send is no round: the app answers it and the scripted rounds do not move.
        if (isWarmupProbe(probe)) return { stepId, executor: 'observer', imageId: c.claim.manifest.imageId, requests: [], durationMs: 1, transport: 'ok', vmHealth: 'ok', http: { status: 204, headers: {}, body: '' } };
        const side = c.req.ref.side === 'pr' ? 'pr' : 'base';
        const unavailable = this.unavailable(c, this.envs[c.req.environmentId], stepId);
        if (unavailable) return unavailable;
        const answer = this.envs[c.req.environmentId].probes?.[probe.id]?.[side]?.(++c.rounds) ?? {};
        // Like the cell's observer: the log holds what was sent, by method and route.
        const sent =
            probe.spec.kind === 'http'
                ? [{ method: probe.spec.method, route: routeShapeOf(probe.spec.path), status: answer.http?.status ?? 200 }]
                : [];
        return {
            stepId,
            executor: 'observer',
            imageId: c.claim.manifest.imageId,
            requests: sent,
            durationMs: 10,
            transport: 'ok',
            vmHealth: 'ok',
            ...answer,
        };
    }

    /** What a probe gets while the app is gone or not yet listening, per the side's knobs; undefined when it answers. */
    private unavailable(c: { req: AcquireRequest; claim: Claim; resetCount: number; notReadyUntil: number }, env: FakeEnvironment, stepId: string): ProbeOutcome | EnvError | undefined {
        const t = this.timingOf(env, c.req.ref.side);
        const fail = t.failAfterReset;
        if (fail && c.resetCount >= (fail === 'unreachable' ? 1 : fail.afterRound)) {
            if (fail === 'unreachable') return { code: 'vm_unhealthy', stepId, vmHealth: 'unreachable' };
            const service = env.expose[0]?.service ?? 'app';
            return { code: 'transport_lost', stepId, services: [{ name: service, state: 'exited', exitCode: fail.exit.code, logTail: fail.exit.logTail }] };
        }
        if (c.notReadyUntil > this.now().getTime()) {
            if (t.notReadyAs === 'unreachable') return { code: 'vm_unhealthy', stepId, vmHealth: 'unreachable' };
            return { stepId, executor: 'observer', imageId: c.claim.manifest.imageId, requests: [], durationMs: 1, transport: 'ok', vmHealth: 'ok', http: { status: 503, headers: {}, body: '' } };
        }
        return undefined;
    }

    async exec(claimId: string, req: ExecRequest): Promise<StepResult | EnvError> {
        const c = this.live(claimId);
        if (!c) return { code: 'lease_expired' };
        const out = this.envs[c.req.environmentId].exec?.(req.command) ?? {};
        return { stepId: req.stepId, exitCode: 0, stdout: '', stderr: '', truncated: false, durationMs: 5, transport: 'ok', ...out };
    }

    async reset(claimId: string, _imageId?: string, roundSnapshotId?: string): Promise<void | EnvError> {
        const c = this.live(claimId);
        if (!c) return { code: 'lease_expired' };
        this.resets.push(claimId);
        this.resetRounds.push(roundSnapshotId);
        const t = this.timingOf(this.envs[c.req.environmentId], c.req.ref.side);
        if (t.resetMs && t.resetMs > 0) await this.wait(t.resetMs);
        c.resetCount++;
        c.notReadyUntil = t.readyAfterMs ? this.now().getTime() + t.readyAfterMs : 0;
    }

    /** A round snapshot of a live claim: one id per claim, as a cell that keeps snapshots answers. */
    async snapshotRound(claimId: string, _stepId: string): Promise<{ id: string; ms: number } | EnvError> {
        if (!this.live(claimId)) return { code: 'lease_expired' };
        const id = `ksn-${createHash('sha256').update(claimId).digest('hex').slice(0, 32)}`;
        this.rounds.set(claimId, id);
        return { id, ms: 1 };
    }

    async upload(claimId: string, req: UploadRequest): Promise<void | EnvError> {
        if (!this.live(claimId)) return { code: 'lease_expired' };
        this.uploads.push({ claimId, ...req });
    }

    /** The health of that org's environment from the boots this fake answered (the last one sets the state). */
    async status(req: { organizationId: string; environmentId: string }): Promise<EnvironmentHealth> {
        const boots = this.boots.get(`${req.organizationId}\u0000${req.environmentId}`) ?? [];
        const last = boots[boots.length - 1];
        const input: EnvironmentHealthInput = { environmentId: req.environmentId, boots };
        if (last) {
            input.state = last.outcome === 'ready' ? 'active' : 'blocked';
            if (last.outcome === 'failed' && last.signature) input.blockers = [{ kind: last.kind ?? 'unknown', signature: last.signature, at: last.at }];
            const env = this.envs[req.environmentId];
            if (last.outcome === 'ready' && env) Object.assign(input, { imageId: env.imageId, cellId: 'fake-cell' });
        }
        return environmentHealthOf(input, this.now());
    }

    async release(claimId: string): Promise<void> {
        const c = this.claims.get(claimId);
        if (c) c.released = true;
        // As a cell does: the claim's round snapshot goes with it.
        this.rounds.delete(claimId);
    }
}
