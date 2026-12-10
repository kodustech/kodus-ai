import { sha256, uuidV5From } from '@libs/runtime/contracts/derive-id';
import type { MachineSize } from '@libs/runtime/contracts/machine-size';
import { prImageUnavailableMessage, type AcquireOptions, type AcquireRequest, type Blocked, type Claim, type EnvironmentRuntime, type EnvError, type ExecRequest, type RecipeForClaim, type StepResult } from '@libs/runtime/environment';

import { ClaimLeaseKeeper, type LeaseKeeperOptions } from '../run/lease-keeper';
import type { LeaseHold } from '../run/ports';

/** What the suite engine asks of the environment. */
export type SuiteEnvironment = Pick<EnvironmentRuntime, 'acquire' | 'exec' | 'release'>;

const exhausted = (): Blocked => ({
    status: 'blocked',
    blockers: [{ kind: 'platform', signature: 'suite_tokens_exhausted', message: 'the suite run has no download token left for another claim' }],
});

/**
 * The environment of one suite run (docs/runtime/e2e-suites.md section 4). The cell revokes a repository download token
 * once it fetched with it, and a suite run holds one claim per shard plus the fresh host and the main host, so each
 * claim is acquired by a client built with a token of its own (`make`, the hub environment of one sealed token). A claim
 * acquired again by its idempotency key (a replay) keeps its client and spends no second token; with none left the
 * acquire is blocked, which the engine reads as infra. Commands and releases go through whichever client acquired the claim.
 */
/**
 * The hub takes a step id only as a UUID. A suite names its steps by what they do (`<suiteRun>-list`, `<key>:poll:3`):
 * the same name always gives the same UUID, so a replayed step is still the same step to the cell.
 */
export function suiteStepId(name: string): string {
    return uuidV5From(sha256(`suite-step:${name}`));
}

export function suiteEnvironment(make: (sealedRepoToken: string) => EnvironmentRuntime, tokens: readonly string[], renewal?: Pick<LeaseKeeperOptions, 'everyMs' | 'retryMs' | 'timers' | 'onEvent'>): SuiteEnvironment {
    const byKey = new Map<string, EnvironmentRuntime>();
    const byClaim = new Map<string, EnvironmentRuntime>();
    const holds = new Map<string, LeaseHold>();
    let next = 0;
    // Tokens no cell ever saw: a claim the hub refused for its PR image before anything was admitted gives its token back, so the
    // shard's fallback acquire (it builds the PR itself, 10.3a) is not refused for want of one (dev 2026-12-09: suite_tokens_exhausted).
    const spare: string[] = [];
    const tokenOf = new Map<string, string>();
    let any: EnvironmentRuntime | undefined;
    const clientFor = (claimId: string): EnvironmentRuntime | undefined => byClaim.get(claimId) ?? any;
    return {
        async acquire(req: AcquireRequest, opts?: AcquireOptions): Promise<Claim | Blocked> {
            let client = byKey.get(req.idempotencyKey);
            if (!client) {
                const token = spare.pop() ?? (next < tokens.length ? tokens[next++] : undefined);
                if (token === undefined) return exhausted();
                client = make(token);
                byKey.set(req.idempotencyKey, client);
                tokenOf.set(req.idempotencyKey, token);
            }
            any ??= client;
            const out = await client.acquire(req, opts);
            const token = tokenOf.get(req.idempotencyKey);
            if (!('claimId' in out) && !out.held && prImageUnavailableMessage(out) && token !== undefined && any !== client) {
                byKey.delete(req.idempotencyKey);
                tokenOf.delete(req.idempotencyKey);
                spare.push(token);
                return out;
            }
            if ('claimId' in out) {
                byClaim.set(out.claimId, client);
                // A claim's lease is 45 minutes from its acquire and a suite outlasts it: keep it leased while the engine holds it.
                const renew = client.renew?.bind(client);
                if (renew && !holds.has(out.claimId)) holds.set(out.claimId, new ClaimLeaseKeeper((claimId) => renew(claimId, 'suite'), renewal).keep([out.claimId]));
            }
            return out;
        },
        async exec(claimId: string, req: ExecRequest): Promise<StepResult | EnvError> {
            const client = clientFor(claimId);
            if (!client) return { code: 'cell_unavailable', cellId: 'unknown' };
            return client.exec(claimId, { ...req, stepId: suiteStepId(req.stepId) });
        },
        async release(claimId: string): Promise<void> {
            holds.get(claimId)?.stop();
            holds.delete(claimId);
            await clientFor(claimId)?.release(claimId);
        },
    };
}

/**
 * `env` with every exec naming `service` (the recipe's `suite.service`): the commands, polls, reads and kills of a suite
 * all run in that one container. A request that already names a service keeps it. Absent service: `env` itself.
 */
export function execInService<E extends Pick<EnvironmentRuntime, 'exec'>>(env: E, service: string | undefined): Pick<EnvironmentRuntime, 'exec'> {
    if (service === undefined) return env;
    return { exec: (claimId: string, req: ExecRequest) => env.exec(claimId, req.service !== undefined ? req : { ...req, service }) };
}

/**
 * `env` with every acquire booting as the environment's Runs do: the recipe its setup recorded (with Kody's build files) and
 * the machine size it booted at. Without them a suite claim booted the checkout's own files: on dev the repository's Dockerfile
 * made the Firebase emulator download from storage.googleapis.com, which the egress refuses, and every shard failed compose_up.
 * A request that already names a recipe or a size keeps it.
 */
export function bootingAsRuns(env: SuiteEnvironment, boot: { recipe?: RecipeForClaim; size?: MachineSize }): SuiteEnvironment {
    if (!boot.recipe && !boot.size) return env;
    return {
        acquire: (req: AcquireRequest, opts?: AcquireOptions) =>
            env.acquire({ ...(boot.recipe ? { recipe: boot.recipe } : {}), ...(boot.size ? { size: boot.size } : {}), ...req }, opts),
        exec: (claimId: string, req: ExecRequest) => env.exec(claimId, req),
        release: (claimId: string) => env.release(claimId),
    };
}
