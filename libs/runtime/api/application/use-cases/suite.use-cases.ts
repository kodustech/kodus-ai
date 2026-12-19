import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';

import { Action, ResourceType } from '@libs/identity/domain/permissions/enums/permissions.enum';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import type { SignedEvidenceUrl } from '@libs/runtime/contracts/evidence';
import { suiteRunIdOfRun } from '@libs/runtime/contracts/derive-id';
import type { RuntimeEnvironmentSuiteView, RuntimeSuiteRunView } from '@libs/runtime/contracts/views/suite';

import {
    RUNTIME_API_CONFIG,
    RUNTIME_CLOCK,
    RUNTIME_ENVIRONMENT_SETUP_READER,
    RUNTIME_GIT_PORT,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    RUNTIME_ORG_REPOSITORIES,
    type RuntimeOrgRepositories,
    type Clock,
    type ProductEnvironmentStore,
    type RuntimeApiConfig,
    type RuntimeEnvironmentSetupReader,
    type RuntimeGitPort,
} from '../../domain/ports';
import { RUNTIME_SUITE_READER, type RuntimeSuiteReader, type StoredSuiteRun } from '../../domain/suite';
import { environmentSuiteView, runSuiteView } from '../../domain/suite-view';
import { environmentRepositoryIds, RuntimeEnvironmentMembers, supportsGitHubCi } from '../environment-members.service';
import { signedEvidenceUrlOf } from '../evidence-url';
import { RuntimeRunAccessService, type RuntimeAuthorization } from '../run-access.service';
import { suiteBatchOf, suiteShardCeiling, type RecipeSuite } from '@libs/runtime/protocol/recipe';
import { suiteTuningHints, type SuiteTuningHint } from '@libs/runtime/suite/tuning';
import { createLogger } from '@libs/core/log/logger';

import { suiteSourceAt, suiteTuningHonored, type SuiteSetup, type SuiteSource } from '../suite-recipe';
import { RuntimeSuiteRetrier } from '../suite-retrier.service';
import { RuntimeSuiteRequester } from '../suite-requester.service';
import { RuntimeSuiteSelection } from '../suite-selection.service';
import { orgOf, validId } from './environment-view';

const tuningLogger = createLogger('RuntimeSuiteTuning');

/** The red specs of the first pass: what "Re-run failed" runs again. */
const RED = new Set(['failed', 'infra', 'not_run']);

/** Loads the suite the worker named for the Run, or 404 when the Run has none: the suite of another organization is never read. */
async function suiteOf(reader: Pick<RuntimeSuiteReader, 'get'>, run: { organizationId: string; runId: string }): Promise<StoredSuiteRun> {
    const stored = await reader.get(run.organizationId, suiteRunIdOfRun(run.organizationId, run.runId));
    if (!stored || stored.run.organizationId !== run.organizationId) throw new NotFoundException('This Run has no e2e suite');
    return stored;
}

/**
 * GET /runtime/runs/:id/suite — the Run page's e2e suite tab (docs/runtime/e2e-suites.md section 13): the Run is loaded and checked like
 * the Run page (another organization's is 404), then the suite the worker named for it is read with the read-only role.
 */
@Injectable()
export class GetRuntimeRunSuiteUseCase {
    constructor(
        private readonly access: RuntimeRunAccessService,
        @Inject(RUNTIME_SUITE_READER) private readonly reader: RuntimeSuiteReader,
    ) {}

    async execute(input: { user: Partial<IUser>; runId: string }): Promise<RuntimeSuiteRunView> {
        const run = await this.access.load({ kind: 'user', user: input.user }, input.runId, Action.Read, ResourceType.RuntimeRun, 'columns');
        return runSuiteView(await suiteOf(this.reader, run));
    }
}

/** How long an unfinished re-run blocks the next: past it, the row is taken to be one a crashed worker never ended. */
const RETRY_LIVE_WINDOW_MS = 2 * 60 * 60_000;

/**
 * POST /runtime/runs/:id/suite/retry — "Re-run failed": gated like "Run again" (it starts the repository's code again). A suite that still
 * runs, a run with nothing red and a recipe that no longer declares a suite are conflicts, answered before any token is minted.
 */
@Injectable()
export class RetryRuntimeRunSuiteUseCase {
    constructor(
        private readonly access: RuntimeRunAccessService,
        @Inject(RUNTIME_SUITE_READER) private readonly reader: RuntimeSuiteReader,
        private readonly retrier: RuntimeSuiteRetrier,
    ) {}

    async execute(input: { user: Partial<IUser>; runId: string }): Promise<{ suiteRunId: string; state: 'queued' }> {
        const run = await this.access.load({ kind: 'user', user: input.user }, input.runId, Action.Create, ResourceType.RuntimeRun, 'columns');
        const stored = await suiteOf(this.reader, run);
        if (!stored.run.finishedAt) throw new ConflictException('The suite is still running');
        if (!stored.results.some((r) => r.phase === 'shard' && RED.has(r.status))) throw new ConflictException('No spec of this suite is left to run again');
        // Each re-run mints tokens and starts hosts: one at a time per suite, so a person cannot stack them a minute apart.
        if (stored.run.prNumber !== undefined && (await this.reader.liveRunAfter(stored.run.organizationId, stored.run.environmentId, stored.run.prNumber, stored.run.finishedAt, RETRY_LIVE_WINDOW_MS))) {
            throw new ConflictException('A re-run of this suite is still running');
        }
        const { suiteRunId } = await this.retrier.retryFailed({ user: input.user, run, suiteRunId: stored.run.suiteRunId, mainSha: stored.run.mainSha });
        return { suiteRunId, state: 'queued' };
    }
}

/**
 * GET /runtime/runs/:id/suite/artifacts — a URL of at most 5 minutes for a file kept for a failed spec. The key is the one the worker stored
 * for that spec and name, found here; a caller never names a key.
 */
@Injectable()
export class GetRuntimeRunSuiteArtifactUseCase {
    constructor(
        private readonly access: RuntimeRunAccessService,
        @Inject(RUNTIME_SUITE_READER) private readonly reader: RuntimeSuiteReader,
        @Inject(RUNTIME_API_CONFIG) private readonly config: RuntimeApiConfig,
        @Inject(RUNTIME_CLOCK) private readonly now: Clock,
    ) {}

    async execute(input: { user: Partial<IUser>; runId: string; spec: string; name: string }): Promise<SignedEvidenceUrl & { key: string }> {
        const run = await this.access.load({ kind: 'user', user: input.user }, input.runId, Action.Read, ResourceType.RuntimeRun, 'columns');
        const stored = await suiteOf(this.reader, run);
        const artifact = stored.results.filter((r) => r.spec === input.spec).flatMap((r) => r.artifacts).find((a) => a.name === input.name);
        if (!artifact) throw new NotFoundException('No such artifact');
        return signedEvidenceUrlOf(this.config, artifact.key, this.now());
    }
}

/** The environment as the settings routes check it: another organization's is 404, then the right on every repository of the environment. */
export async function environmentFor(
    environments: Pick<ProductEnvironmentStore, 'get'>,
    authorization: RuntimeAuthorization,
    members: RuntimeEnvironmentMembers | undefined,
    user: Partial<IUser>,
    environmentId: string,
    action: Action,
) {
    const organizationId = orgOf(user);
    const env = validId(environmentId) ? await environments.get(organizationId, environmentId) : null;
    if (!env || env.organizationId !== organizationId) throw new NotFoundException('Environment not found');
    await authorization.ensure({ user, action, resource: ResourceType.RuntimeEnvironment, repoIds: await environmentRepositoryIds(members, env) });
    return env;
}

/**
 * GET /runtime/environments/:id/suite — Settings, e2e suite: what the recipe declares at the environment's main commit (shown read-only),
 * the last baseline, whether selection is on or the shadow check paused it, and whether the suite runs on every push.
 */
@Injectable()
export class GetRuntimeEnvironmentSuiteUseCase {
    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE) private readonly environments: Pick<ProductEnvironmentStore, 'get'>,
        @Inject(AuthorizationService) private readonly authorization: RuntimeAuthorization,
        @Inject(RuntimeEnvironmentMembers) private readonly members: RuntimeEnvironmentMembers,
        @Inject(RUNTIME_SUITE_READER) private readonly reader: RuntimeSuiteReader,
        @Inject(RUNTIME_GIT_PORT) private readonly git: Pick<RuntimeGitPort, 'readFileAtCommit'>,
        @Inject(RUNTIME_ENVIRONMENT_SETUP_READER) private readonly setups: Pick<RuntimeEnvironmentSetupReader, 'get'>,
        @Inject(RUNTIME_API_CONFIG) private readonly config: Pick<RuntimeApiConfig, 'suiteCi'>,
        @Inject(RUNTIME_ORG_REPOSITORIES) private readonly repositories?: RuntimeOrgRepositories,
    ) {}

    async execute(input: { user: Partial<IUser>; environmentId: string }): Promise<RuntimeEnvironmentSuiteView> {
        const env = await environmentFor(this.environments, this.authorization, this.members, input.user, input.environmentId, Action.Read);
        const setup = await this.setups.get(env.organizationId, env.environmentId);
        const mainSha = setup?.sha;
        const repo = { organizationId: env.organizationId, teamId: env.teamId, repositoryId: env.repositoryId, repositoryName: env.repositoryName };
        const [found, selection, lastBaseline, baselineRequest, github] = await Promise.all([
            mainSha ? suiteSourceAt(this.git, repo, mainSha, setup) : undefined,
            this.reader.selectionState(env.organizationId, env.environmentId),
            this.reader.lastBaseline(env.organizationId, env.environmentId),
            this.reader.lastBaselineRequest(env.organizationId, env.environmentId),
            this.repositories && supportsGitHubCi(env, this.repositories),
        ]);
        const braked = (selection.off && selection.offBy !== 'person') || selection.fullPrsLeft > 0;
        const miss = braked ? await this.reader.lastMiss(env.organizationId, env.environmentId, selection.reenabledAt) : null;
        const recipe = found ? declaredSuite(found.suite, found.source, setup) : undefined;
        const hints = found ? await this.hintsFor(env.organizationId, env.environmentId, found.suite, recipe!.tuning === 'declared') : [];
        return environmentSuiteView({
            environmentId: env.environmentId,
            ...(recipe ? { recipe } : {}),
            ...(hints.length ? { hints } : {}),
            lastBaseline,
            baselineRequest,
            selection,
            miss,
            ci: { github, policy: env.suiteCiPolicy, events: env.suiteCiEvents, setting: env.suiteCi ?? null, deployment: !!this.config.suiteCi },
        });
    }

    /** The measured hints for the declared suite; none when nothing is measured, or the read fails (the screen still loads). */
    private async hintsFor(organizationId: string, environmentId: string, suite: RecipeSuite, honored: boolean): Promise<SuiteTuningHint[]> {
        if (!this.reader.specStatsSummary) return [];
        const stats = await this.reader.specStatsSummary(organizationId, environmentId).catch((error: unknown) => {
            tuningLogger.warn({ message: 'suite tuning stats unreadable', context: 'GetRuntimeEnvironmentSuiteUseCase', error: error instanceof Error ? error : new Error(String(error)), metadata: { organizationId, environmentId } });
            return null;
        });
        if (!stats) return [];
        return suiteTuningHints({
            ...stats,
            recipe: {
                honored,
                ...(suite.shards !== undefined ? { shards: suite.shards } : {}),
                ...(suite.timeoutSeconds?.shard !== undefined ? { shardTimeoutSeconds: suite.timeoutSeconds.shard } : {}),
                ...(suite.timeoutSeconds?.spec !== undefined ? { specTimeoutSeconds: suite.timeoutSeconds.spec } : {}),
                ...(suite.batch?.specs !== undefined ? { batchSpecs: suite.batch.specs } : {}),
            },
        });
    }
}

/**
 * The suite block as Settings shows it: what the recipe declares, where it was read, and whether its tuning keys apply. One rule for
 * every source (the repository file, a recipe saved in Kodus as Cloud or Git configuration, an inferred or authored one), the same the
 * worker applies when it runs the suite.
 */
export function declaredSuite(suite: RecipeSuite, source: SuiteSource, setup?: SuiteSetup) {
    const honored = suiteTuningHonored(source, setup);
    const batch = suiteBatchOf(suite.batch, honored);
    const origin = source === 'environment' ? setup?.recipe?.origin : undefined;
    return {
        runner: suite.runner,
        specs: suite.specs,
        command: suite.command,
        ...(suite.cwd ? { cwd: suite.cwd } : {}),
        ...(suite.results?.junit ? { results: { junit: suite.results.junit } } : {}),
        ...(suite.shards !== undefined ? { shards: suite.shards } : {}),
        gate: suite.gate,
        baseline: suite.baseline,
        source,
        ...(origin ? { origin } : {}),
        tuning: (honored && (suite.shards !== undefined || batch) ? 'declared' : 'automatic') as 'declared' | 'automatic',
        maxHosts: suiteShardCeiling(suite.shards, honored),
        ...(batch ? { batch } : {}),
        ...(suite.timeoutSeconds?.spec !== undefined ? { specTimeoutSeconds: suite.timeoutSeconds.spec } : {}),
        ...(suite.timeoutSeconds?.shard !== undefined ? { shardTimeoutSeconds: suite.timeoutSeconds.shard } : {}),
    };
}

/**
 * POST /runtime/environments/:id/suite/selection/resume — "Resume selection": the same right as the environment's other settings (Manage).
 * It asks the Runtime through the outbox; the Runtime's selection state is never written from here.
 */
@Injectable()
export class ResumeSuiteSelectionUseCase {
    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE) private readonly environments: Pick<ProductEnvironmentStore, 'get'>,
        @Inject(AuthorizationService) private readonly authorization: RuntimeAuthorization,
        @Inject(RuntimeEnvironmentMembers) private readonly members: RuntimeEnvironmentMembers,
        private readonly selection: RuntimeSuiteSelection,
    ) {}

    async execute(input: { user: Partial<IUser>; environmentId: string }): Promise<{ state: 'requested' }> {
        const env = await environmentFor(this.environments, this.authorization, this.members, input.user, input.environmentId, Action.Manage);
        await this.selection.set({ user: input.user, organizationId: env.organizationId, environmentId: env.environmentId, selection: 'on' });
        return { state: 'requested' };
    }
}

/** A private CI measurement on a pinned PR head: no check, no supersede, no quarantine or timing writes. The result is read back from the same environment. */
@Injectable()
export class SuiteBenchmarkUseCase {
    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE) private readonly environments: Pick<ProductEnvironmentStore, 'get'>,
        @Inject(AuthorizationService) private readonly authorization: RuntimeAuthorization,
        @Inject(RuntimeEnvironmentMembers) private readonly members: RuntimeEnvironmentMembers,
        @Inject(RuntimeSuiteRequester) private readonly requester: Pick<RuntimeSuiteRequester, 'requestCi'>,
        @Inject(RUNTIME_SUITE_READER) private readonly reader: Pick<RuntimeSuiteReader, 'get'>,
    ) {}

    async start(input: { user: Partial<IUser>; environmentId: string; body: {
        requestId: string; prNumber: number; headSha: string; maxShards: number; reuseRunner?: boolean; specs?: string[];
    } }) {
        const environment = await environmentFor(this.environments, this.authorization, this.members, input.user, input.environmentId, Action.Manage);
        const { prNumber, headSha, requestId, maxShards, reuseRunner, specs } = input.body;
        const outcome = await this.requester.requestCi({
            environment, prNumber, expectedHead: headSha, askedBy: requestId,
            benchmark: { maxShards, reuseRunner: reuseRunner ?? false, ...(specs ? { specs } : {}) },
        });
        if (outcome.status === 'skipped') throw new ConflictException(outcome.reason);
        return { ...outcome, publish: false };
    }

    async result(input: { user: Partial<IUser>; environmentId: string; suiteRunId: string }) {
        const env = await environmentFor(this.environments, this.authorization, this.members, input.user, input.environmentId, Action.Manage);
        const stored = validId(input.suiteRunId) ? await this.reader.get(env.organizationId, input.suiteRunId) : null;
        if (!stored?.run.benchmark || stored.run.organizationId !== env.organizationId || stored.run.environmentId !== env.environmentId || stored.run.repositoryId !== env.repositoryId) throw new NotFoundException('Benchmark not found');
        return { ...runSuiteView(stored), benchmark: stored.run.benchmark, publish: false };
    }
}
