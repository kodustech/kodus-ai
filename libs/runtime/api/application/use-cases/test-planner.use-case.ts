import {
    BadGatewayException,
    BadRequestException,
    ForbiddenException,
    Inject,
    Injectable,
    Optional,
    ServiceUnavailableException,
    UnauthorizedException,
} from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { RUN_PLAN_LIMITS, type RunPlanResponse, RunPlanRequestSchema } from '@libs/runtime/contracts/run-plan';

import { decideBudget, tightestBudgetScope } from '../../domain/budget';
import {
    RUNTIME_AGENT_RUNNER_FACTORY,
    RUNTIME_API_CONFIG,
    RUNTIME_CLOCK,
    RUNTIME_GIT_PORT,
    RUNTIME_LLM_USAGE_STORE,
    RUNTIME_RUN_PROJECTION_STORE,
    RUNTIME_LLM_PAYER,
    RUNTIME_SETTINGS_STORE,
    type RuntimeLlmPayerResolver,
    type Clock,
    type RunProjectionReader,
    type RuntimeAgentRunnerFactory,
    type RuntimeApiConfig,
    type RuntimeGitPort,
    type RuntimeLlmUsageStore,
    type RuntimeSettingsStore,
} from '../../domain/ports';
import { InvalidRunTokenError, isSetupToken, verifyRunToken } from '../../domain/run-token';
import { withFailureContext } from '../failure-context';
import { GitRepoReader } from '../recipe-author/git-repo-reader';
import { providerQuotaExhaustion } from '../../domain/provider-quota';
import { type BudgetRefusal, liveRunFor, llmBudgetExceeded, llmQuotaExhausted, orgLlmBudget, reservationFor, type ReservationRequest, withReservation } from '../llm-run-budget';
import { planWithoutModel } from '@libs/runtime/planner/plan-without-model';
import { planTests, plannerRoundTokens } from '@libs/runtime/planner/test-planner.agent';
import { RunFileTexts } from '@libs/runtime/planner/run-file-texts';

/** The task the Run's budget counts the planner's tokens under (the worker's 2-turn plan used the same). */
export const TEST_PLANNER_TASK = 'runtime.plan';
/** Tokens the Run's budget must still have for a round to start: below it the agent could not read and submit. */
export const TEST_PLANNER_MIN_TOKENS = 20_000;
/** One round, model calls and Git reads, stops here. */
export const TEST_PLANNER_TIMEOUT_MS = 4 * 60_000;
export const TEST_PLANNER_UNAVAILABLE = { code: 'llm_unavailable', message: "Kody's model call failed" } as const;
/** The provider is overloaded or rate limiting us (429, 503, 529): the worker retries a 503 after a pause. */
export const TEST_PLANNER_OVERLOADED = { statusCode: 503, code: 'llm_overloaded', message: "The model provider is overloaded; try again shortly" } as const;
const PROVIDER_OVERLOAD_STATUSES: ReadonlySet<number> = new Set([429, 503, 529]);

const MAX_BODY_CHARS = 200_000;
const counted = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : undefined);

/**
 * POST /internal/runtime/plan. The worker's `agent:plan` step asks
 * the product to plan the Run's probes, with the Run token. The agent runs
 * here, on the org's LLM_TASK.runtime slot, and the key never reaches the
 * worker or the cell. It reads the base commit the Run projection
 * records, through the Git integration, and the changed files at the head;
 * the commands it wants on the base machine go back to the worker, which runs
 * them as exec steps and calls again. Each round's tokens are reserved under
 * the Run's budget scopes before it starts and settled with what the model
 * reported.
 */
@Injectable()
export class RuntimeTestPlannerUseCase {
    private readonly logger = createLogger(RuntimeTestPlannerUseCase.name);
    /** The file texts each plan in flight (one Run of one org) read, so its later rounds never read one again. */
    private readonly fileTexts = new RunFileTexts();

    constructor(
        @Inject(RUNTIME_API_CONFIG)
        private readonly config: RuntimeApiConfig,
        @Inject(RUNTIME_CLOCK)
        private readonly now: Clock,
        @Inject(RUNTIME_RUN_PROJECTION_STORE)
        private readonly runs: RunProjectionReader,
        @Inject(RUNTIME_LLM_USAGE_STORE)
        private readonly usage: RuntimeLlmUsageStore,
        @Inject(RUNTIME_GIT_PORT)
        private readonly git: RuntimeGitPort,
        @Inject(RUNTIME_AGENT_RUNNER_FACTORY)
        private readonly runners: RuntimeAgentRunnerFactory,
        @Optional()
        @Inject(RUNTIME_SETTINGS_STORE)
        private readonly settings?: Pick<RuntimeSettingsStore, 'getOrganization'>,
        @Optional()
        @Inject(RUNTIME_LLM_PAYER)
        private readonly payer?: RuntimeLlmPayerResolver,
    ) {}

    async execute(input: { authorization?: string; body: unknown; signal?: AbortSignal }): Promise<RunPlanResponse> {
        if (!this.config.runTokenSecret) throw new ServiceUnavailableException('Runtime test planner is not configured');
        const token = /^Bearer\s+(\S+)$/i.exec(input.authorization ?? '')?.[1];
        if (!token) throw new UnauthorizedException('Run token required');
        // Only a Run token: a setup plans no probes.
        if (isSetupToken(token)) throw new UnauthorizedException('Invalid run token (a setup token)');
        let claims: ReturnType<typeof verifyRunToken>;
        try {
            claims = verifyRunToken(token, this.config.runTokenSecret, this.now());
        } catch (e) {
            if (e instanceof InvalidRunTokenError) throw new UnauthorizedException(`Invalid run token (${e.reason})`);
            throw e;
        }

        if (JSON.stringify(input.body ?? null).length > MAX_BODY_CHARS) throw new BadRequestException('request too large');
        const parsed = RunPlanRequestSchema.safeParse(input.body);
        if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
        const req = parsed.data;

        const run = await liveRunFor(this.runs, claims, req.runId);
        if (run.repositoryId !== claims.repositoryId) throw new ForbiddenException('The run token is for another repository');

        // Nothing the diff changed has behavior to probe (only the recipe, lockfiles or docs): no
        // model call and no tokens, an empty plan the worker checks as any other.
        if (!req.entryPoints.length) {
            return { status: 'planned', plan: { probes: [], tests: [], claims: [], cannotProve: [] }, rejected: [], usage: { inputTokens: 0, outputTokens: 0 }, steps: 0 };
        }
        // Only dependency versions or comments moved: nothing a targeted probe reaches. Each file goes in
        // cannotProve with why, and no model call is made (plan-without-model.ts).
        const planned = planWithoutModel(req);
        if (planned) return { status: 'planned', plan: planned, rejected: [], usage: { inputTokens: 0, outputTokens: 0 }, steps: 0 };

        // The team the product signed into the token, never the Runtime's projection.
        const orgTeam = { organizationId: claims.organizationId, teamId: claims.teamId };
        const agent = await this.runners.forOrganization(orgTeam, { runId: run.runId, task: TEST_PLANNER_TASK, repositoryId: run.repositoryId, environmentId: run.environmentId, prNumber: run.prNumber });
        if (!agent) throw new ServiceUnavailableException('No LLM is configured for the Kody Runtime of this organization');

        // Reserve the round's tokens up front under the Run's scopes; the round never spends past it.
        const limits = await orgLlmBudget(this.config, this.settings, claims.organizationId, this.payer);
        let refused: BudgetRefusal | undefined;
        const decide = (spend: Parameters<ReservationRequest['decide']>[0]) => {
            const d = decideBudget(spend, limits, claims.maxTokens);
            if (d.allowed === false) {
                refused = d;
                return null;
            }
            const tokens = Math.min(plannerRoundTokens(req.round), d.remaining);
            if (tokens < TEST_PLANNER_MIN_TOKENS) {
                refused = tightestBudgetScope(spend, limits, claims.maxTokens);
                return null;
            }
            return tokens;
        };
        const target = { ...orgTeam, repositoryId: run.repositoryId, repositoryName: run.repositoryName };
        const round = await withReservation(
            this.usage,
            reservationFor({ ...run, task: TEST_PLANNER_TASK, ...(claims.fork ? { fork: true } : {}) }, this.now(), decide),
            async (reservation) => {
                const base = new GitRepoReader(this.git, { ...target, sha: run.baseSha });
                const head = new GitRepoReader(this.git, { ...target, sha: run.headSha });
                const timeout = AbortSignal.timeout(TEST_PLANNER_TIMEOUT_MS);
                try {
                    return await planTests(
                        { runner: agent.runner, base, head },
                        {
                            runId: run.runId,
                            // The org the product signed into the Run token, never the request body.
                            organizationId: claims.organizationId,
                            repositoryName: run.repositoryName,
                            baseSha: run.baseSha,
                            request: req,
                            maxTokens: reservation.tokens,
                            signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
                            fileTexts: { memo: this.fileTexts, headSha: run.headSha },
                        },
                    );
                } catch (e) {
                    this.fileTexts.dropRun(claims.organizationId, run.runId);
                    // Logged once, by the API's exception filter: the 502 carries the ids and the round's error as its cause.
                    throw withFailureContext(new BadGatewayException(TEST_PLANNER_UNAVAILABLE), { runId: run.runId, organizationId: run.organizationId, round: req.round }, e);
                }
            },
            // What a failed round spent before it failed is unknown: the reservation stays counted.
            { onFailure: 'count_reserved', busyAsUnavailable: true, model: agent.model },
        );
        if (!round.reserved) {
            this.fileTexts.dropRun(claims.organizationId, run.runId);
            const r = refused ?? { exhausted: 'run', spent: 0, limit: 0 };
            // The scope, spent and limit ride in the 429's body; the API's exception filter logs it with the ids.
            throw withFailureContext(llmBudgetExceeded(r, { runId: run.runId, organizationId: run.organizationId }), { runId: run.runId, organizationId: run.organizationId });
        }
        const { reservation, value: result } = round;

        const inputTokens = counted(result.usage.inputTokens);
        const outputTokens = counted(result.usage.outputTokens);
        // A provider that reports nothing keeps the reservation counted, never a free round.
        const usage = inputTokens || outputTokens ? { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 } : { inputTokens: reservation.tokens, outputTokens: 0 };
        await this.usage
            .settle(reservation.reservationId, { ...usage, ...(agent.model ? { model: agent.model } : {}) })
            .catch((err: unknown) =>
                this.logger.error({
                    message: 'Runtime test planner: settling the round failed; the reservation stays counted',
                    context: RuntimeTestPlannerUseCase.name,
                    error: err instanceof Error ? err : undefined,
                    metadata: { runId: run.runId, organizationId: run.organizationId, reserved: reservation.tokens },
                }),
            );

        const { runStatus, providerStatus, providerFailure, finder, ...answer } = result;
        // Each round that walked the import graph says what it read new (what the commit cache and the Run's texts held
        // is never read again) and whether the read budget cut it.
        if (finder.graph) {
            this.logger.log({
                message: 'Runtime test planner entry finder',
                context: RuntimeTestPlannerUseCase.name,
                metadata: {
                    runId: run.runId,
                    organizationId: run.organizationId,
                    round: req.round,
                    reads: finder.graph.reads,
                    calls: finder.graph.calls,
                    stopped: finder.graph.stopped,
                    capHit: finder.capHit === true,
                    unmapped: finder.unmapped,
                    filesWithRoutes: finder.filesWithRoutes,
                    candidates: finder.candidates,
                    ms: finder.ms,
                },
            });
        }
        // The model failed before Kody submitted anything: no plan of Kody's, the Run errors as on any LLM failure,
        // except a provider overload, which is retryable. (Our own budget refusal never gets here: it is the 429 above.)
        if (answer.status === 'no_plan' && runStatus === 'error') {
            // A spent quota is not an overload: it comes back in hours or days, so it gets its own answer, which the worker never retries.
            const quota = providerQuotaExhaustion(providerFailure, this.now());
            if (quota) {
                this.fileTexts.dropRun(claims.organizationId, run.runId);
                throw withFailureContext(llmQuotaExhausted(quota, { runId: run.runId, organizationId: run.organizationId }), { runId: run.runId, organizationId: run.organizationId, round: req.round });
            }
            if (providerStatus !== undefined && PROVIDER_OVERLOAD_STATUSES.has(providerStatus)) {
                throw withFailureContext(new ServiceUnavailableException(TEST_PLANNER_OVERLOADED), { runId: run.runId, organizationId: run.organizationId, round: req.round });
            }
            this.fileTexts.dropRun(claims.organizationId, run.runId);
            throw new BadGatewayException(TEST_PLANNER_UNAVAILABLE);
        }
        // The last round a plan may have: nothing reads the Run's texts again.
        if (req.round >= RUN_PLAN_LIMITS.maxExecRounds) this.fileTexts.dropRun(claims.organizationId, run.runId);
        this.logger.log({
            message: 'Runtime test planner round finished',
            context: RuntimeTestPlannerUseCase.name,
            metadata: {
                runId: run.runId,
                organizationId: run.organizationId,
                round: req.round,
                status: answer.status,
                steps: answer.steps,
                ...(answer.status === 'planned'
                    ? {
                          probes: answer.plan.probes.length,
                          rejected: answer.rejected.length,
                          // Why probes were refused (closed kinds, counted: never a value the plan carried) and the closed causes the planner gave for what it left untested.
                          ...(answer.rejected.length ? { rejectedKinds: rejectedKindCounts(answer.rejected) } : {}),
                          ...((answer.plan.allDeclinedCauses ?? answer.plan.declinedCauses)?.length ? { declined: declinedCauseCounts(answer.plan.allDeclinedCauses ?? answer.plan.declinedCauses ?? []) } : {}),
                      }
                    : {}),
                ...(answer.status === 'explore' ? { commands: answer.commands.length } : {}),
                finder,
                ...usage,
            },
        });
        return { ...answer, usage };
    }
}

/**
 * The fixed part of each refusal the plan check writes (libs/runtime/contracts/run-plan.ts `checkPlanSubmission`, `planProblems`), in the
 * order tried. A refusal quotes the plan (probe ids, routes, roles, services, schema messages), so the log keeps only the
 * kind: a closed word, never a value.
 */
const REJECTED_KINDS: ReadonlyArray<readonly [kind: string, test: RegExp]> = [
    // The planner's own header over a round whose every submission was refused (test-planner.agent.ts), and the plan
    // problems (run-plan.ts planProblems): not refusals of the schema, so never counted as one.
    ['refused_submissions', /^plan: the checks refused \d+ submission\(s\)/],
    ['not_probed_or_declined', /: no probe tests it and it is not in cannotProve/],
    ['entry_not_in_diff', /^probe [^:]*: its entryPoint is not one of the diff; /],
    ['too_many_probes', /^probes: only the first /],
    ['bad_assertions', /: assertions must be closed HTTP expectations/],
    ['body_without_content_type', /: a nonempty HTTP body requires one explicit/],
    ['shell_cannot_decide', /: shell is internal evidence/],
    ['duplicate_id', /: duplicate id$/],
    ['browser_target_not_http', /: browser target .* is not one of the http targets/],
    ['route_misses_change', /does not call the changed function of /],
    ['expects_refusal', /a refusal before the handler/],
    ['browser_with_login', /: a browser probe cannot carry a login/],
    ['undeclared_role', /: role ".*" is not declared in the recipe/],
    ['test_entry_not_in_diff', /^test [^:]*: entry point is not one of the diff$/],
    ['invalid_test', /^test: /],
    ['invalid_browser', /^probe [^:]*: (browser replay|a browser probe)/],
    ['invalid_given', /^probe [^:]*: given/],
    ['invalid_probe', /^probe [^:]*: /],
];

/** How many refusals of each closed kind a round had (`schema` for a probe the schema refused, `other` when no kind matches). */
export function rejectedKindCounts(rejected: readonly string[]): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const reason of rejected) {
        const kind = REJECTED_KINDS.find(([, test]) => test.test(reason))?.[0] ?? (/^[^\s:]+: /.test(reason) || reason === 'invalid probe' ? 'schema' : 'other');
        counts[kind] = (counts[kind] ?? 0) + 1;
    }
    return counts;
}

/** How many entry points the planner declined per closed cause (run-plan.ts CANNOT_PROVE_CAUSES): fixed words and numbers. */
export function declinedCauseCounts(causes: ReadonlyArray<{ cause: string }>): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const { cause } of causes) counts[cause] = (counts[cause] ?? 0) + 1;
    return counts;
}
