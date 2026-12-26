import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'crypto';

import { LLM_TASK, isByokConfig } from '@libs/llm/byok-config';
import type { BYOKConfig, NormalizedModel } from '@libs/llm/byok-config';
import { resolveTaskSlot } from '@libs/llm/resolve-task-model';
import { resolveModelSlot } from '@libs/llm/resolve-model-slot';
import { overrideContext } from '@libs/llm/routing-strategy';
import {
    isHeavyReview,
    type RequestedReviewMode,
} from '@libs/code-review/domain/review-mode';
import { getMappedPlatform } from '@libs/common/utils/webhooks';
import { stripCurlyBracesFromUUIDs } from '@libs/platform/domain/platformIntegrations/types/webhooks/webhooks-bitbucket.type';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';

import {
    OrganizationParametersKey,
    ParametersKey,
    PlatformType,
} from '@libs/core/domain/enums';
import {
    IWorkflowJobRepository,
    WORKFLOW_JOB_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/workflow-job.repository.contract';
import {
    IOutboxMessageRepository,
    OUTBOX_MESSAGE_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import { IWorkflowJob } from '@libs/core/workflow/domain/interfaces/workflow-job.interface';
import { DistributedLockService } from '@libs/core/workflow/infrastructure/distributed-lock.service';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import {
    IMessageBrokerService,
    MESSAGE_BROKER_SERVICE_TOKEN,
} from '@libs/core/domain/contracts/message-broker.service.contracts';
import type { DistributedLock } from '@libs/core/workflow/infrastructure/distributed-lock.service';

type MainByokSlotConfig = NormalizedModel;

@Injectable()
export class ByokConcurrencyGateService {
    private readonly logger = createLogger(ByokConcurrencyGateService.name);
    private static readonly BASE_DELAY_MS = 15_000;
    private static readonly MAX_DELAY_MS = 5 * 60_000;
    private static readonly MAX_DEFERRALS = 10;
    // Scans yield to waiting reviews (see tryEnter), so one can be deferred
    // far longer than a review: 100 deferrals ≈ 8 h at the MAX_DELAY_MS cap.
    // Counted per slice job (a deferred job re-publishes itself; the counter
    // resets only when a slice runs and queues its continuation), so a scan
    // that never gets a slot fails visibly after ~8 h - the limit is too low
    // anyway - while scans that do run slices are never failed for yielding.
    // TUNABLE (#3192 review, 2026-12-23: ~100 ≈ 8 h).
    private static readonly SECURITY_SCAN_MAX_DEFERRALS = 100;

    constructor(
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService: IOrganizationParametersService,
        private readonly distributedLockService: DistributedLockService,
        @Inject(WORKFLOW_JOB_REPOSITORY_TOKEN)
        private readonly jobRepository: IWorkflowJobRepository,
        @Inject(OUTBOX_MESSAGE_REPOSITORY_TOKEN)
        private readonly outboxRepository: IOutboxMessageRepository,
        @Inject(MESSAGE_BROKER_SERVICE_TOKEN)
        private readonly messageBroker: IMessageBrokerService,
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService?: IParametersService,
    ) {}

    async tryEnter(
        job: IWorkflowJob,
    ): Promise<
        | { kind: 'unlimited' }
        | { kind: 'acquired'; lock: DistributedLock }
        | { kind: 'deferred'; delayMs: number; deferredCount: number }
        | { kind: 'exhausted'; deferredCount: number }
    > {
        const gated = await this.getLimitedMainConfig(job);
        if (!gated) {
            return { kind: 'unlimited' };
        }
        const { slot: slotConfig, accountLimit } = gated;

        const scopeKey = this.buildScopeKey(job, slotConfig);

        // Scans yield to waiting reviews (#3192 review). A scan slice
        // queues its continuation before the slot is released, so it re-acquires
        // within seconds — at limit 1 a scan would hold the only slot for its
        // whole run and a deferred review would exhaust its ~33-min budget and
        // fail (pre-fix, scans bypassed the gate and reviews ran). When a review
        // is queued, a scan caps at accountLimit - 1 slots: at limit 1 that is 0,
        // so the scan defers entirely and the review goes first; at limit >= 2 it
        // reserves the last slot. Scans carry a far larger deferral budget
        // (SECURITY_SCAN_MAX_DEFERRALS) so yielding never becomes a failed scan.
        const isScan = job.workflowType === WorkflowType.SECURITY_SCAN;
        let effectiveLimit = accountLimit;
        if (isScan && (await this.hasWaitingReview(job))) {
            effectiveLimit = Math.max(0, accountLimit - 1);
        }

        // Sized by the ACCOUNT's limit, not the routed model's: the slot set
        // is shared by every alias of the account, so a per-model size let a
        // high-limit alias hold every slot and starve a low-limit one until
        // its jobs exhausted the gate (accountWideLimit).
        for (let slotIndex = 0; slotIndex < effectiveLimit; slotIndex++) {
            const lock = await this.distributedLockService.acquire(
                `${scopeKey}:slot:${slotIndex}`,
            );

            if (lock) {
                this.logger.log({
                    message:
                        '[BYOK-CONCURRENCY-GATE] acquired distributed BYOK slot',
                    context: ByokConcurrencyGateService.name,
                    metadata: {
                        jobId: job.id,
                        scopeKey,
                        slotIndex,
                        accountLimit,
                    },
                });

                return { kind: 'acquired', lock };
            }
        }

        const deferredCount = this.getDeferredCount(job) + 1;
        const maxDeferrals = isScan
            ? ByokConcurrencyGateService.SECURITY_SCAN_MAX_DEFERRALS
            : ByokConcurrencyGateService.MAX_DEFERRALS;

        if (deferredCount > maxDeferrals) {
            this.logger.error({
                message:
                    '[BYOK-CONCURRENCY-GATE] max deferrals exceeded — giving up',
                context: ByokConcurrencyGateService.name,
                metadata: {
                    jobId: job.id,
                    scopeKey,
                    deferredCount,
                    maxDeferrals,
                },
            });

            // This branch used to force-acquire `slot:0` with a 30 s TTL
            // when no slot came free. The TTL auto-released the lock while
            // the review (6-40 min) was still running: the next job entered
            // on the freed slot and two reviews ran concurrently — the
            // limit the gate exists to enforce, defeated by the gate's own
            // exhaustion path (#2234). A TTL bought no crash-safety: a
            // session advisory lock releases when its session dies and a
            // lease expires on its own, so the only thing the TTL ever did
            // was leak the slot. Give up instead, and let the caller answer
            // the person who asked.
            //
            // Deferring again here made MAX_DEFERRALS a label rather than a
            // limit: production showed `deferredCount` at 452 against a cap
            // of 10, across 315 jobs and 4 organizations -- 1416 error lines
            // in 24h from one service, and four customers whose reviews never
            // ran and who were never told. A cap that does not stop anything
            // is worse than no cap: it spends the retry budget forever and
            // reports the fact at `error` on every turn, which trains
            // everyone to ignore the log.
            return { kind: 'exhausted', deferredCount };
        }

        const delayMs = this.calculateDelayMs(deferredCount);

        this.logger.warn({
            message: '[BYOK-CONCURRENCY-GATE] all slots busy, deferring job',
            context: ByokConcurrencyGateService.name,
            metadata: {
                jobId: job.id,
                scopeKey,
                accountLimit,
                deferredCount,
                delayMs,
            },
        });

        return { kind: 'deferred', delayMs, deferredCount };
    }

    /**
     * Defers a job by writing an outbox entry with a future `nextAttemptAt`.
     * The existing outbox relay picks it up after the delay and publishes
     * to the regular workflow exchange — no delayed-exchange plugin needed.
     */
    async deferJob(
        job: IWorkflowJob,
        deferred: { delayMs: number; deferredCount: number },
    ): Promise<void> {
        const nextAttemptAt = new Date(Date.now() + deferred.delayMs);

        await this.jobRepository.update(job.id, {
            status: JobStatus.PENDING,
            scheduledAt: nextAttemptAt,
            lastError:
                'Waiting for a BYOK concurrency slot before starting agent review',
            metadata: {
                ...(job.metadata || {}),
                byokConcurrencyGate: {
                    deferredCount: deferred.deferredCount,
                    delayMs: deferred.delayMs,
                    deferredAt: new Date().toISOString(),
                    nextAttemptAt: nextAttemptAt.toISOString(),
                },
            },
        });

        const payload = {
            jobId: job.id,
            correlationId: job.correlationId,
            workflowType: job.workflowType,
            handlerType: job.handlerType,
            organizationId: job.organizationAndTeamData?.organizationId,
            teamId: job.organizationAndTeamData?.teamId,
        };

        await this.outboxRepository.create({
            jobId: job.id,
            exchange: 'workflow.exchange',
            routingKey: `workflow.jobs.deferred.${job.workflowType}`,
            payload: this.messageBroker.transformMessageToMessageBroker({
                eventName: 'workflow.jobs.deferred',
                message: payload,
            }) as unknown as Record<string, unknown>,
            nextAttemptAt,
        });

        this.logger.warn({
            message:
                '[BYOK-CONCURRENCY-GATE] deferred workflow job via outbox relay',
            context: ByokConcurrencyGateService.name,
            metadata: {
                jobId: job.id,
                correlationId: job.correlationId,
                delayMs: deferred.delayMs,
                deferredCount: deferred.deferredCount,
                nextAttemptAt: nextAttemptAt.toISOString(),
            },
        });
    }

    private async getLimitedMainConfig(
        job: IWorkflowJob,
    ): Promise<{ slot: MainByokSlotConfig; accountLimit: number } | null> {
        const organizationAndTeamData = job.organizationAndTeamData;
        if (!organizationAndTeamData?.organizationId) {
            return null;
        }

        try {
            const byokParameter =
                await this.organizationParametersService.findByKey(
                    OrganizationParametersKey.BYOK_CONFIG,
                    organizationAndTeamData,
                );

            // Most orgs cap nothing: answer before reading the review's route,
            // which costs a config read on every job.
            const models = (
                byokParameter?.configValue as BYOKConfig | null | undefined
            )?.models;
            if (!models?.some((m) => (m?.maxConcurrentRequests ?? 0) > 0)) {
                return null;
            }

            const route = await this.reviewRoute(job);

            // Resolve the review's slot through the SAME resolution primitive
            // every consumer uses (`resolveTaskSlot`: isByokConfig guard →
            // StaticTaskStrategy → resolveModelSlot) — NOT a parallel resolver.
            // The slot carries CIPHERTEXT apiKey and is used only for the scope
            // key hash + the concurrency limit — the gate NEVER decrypts, so we
            // route to the slot WITHOUT building a model (no buildModelFromSlot).
            const { slot: mainConfig } = resolveTaskSlot(
                byokParameter?.configValue as BYOKConfig | null | undefined,
                route.heavy ? LLM_TASK.codeReviewHeavy : LLM_TASK.codeReview,
                {
                    ctx: overrideContext(route.byokModelId, route.byokModel),
                },
            );

            if (
                !mainConfig?.provider ||
                !mainConfig?.model ||
                !mainConfig?.apiKey ||
                !mainConfig.maxConcurrentRequests ||
                mainConfig.maxConcurrentRequests <= 0
            ) {
                return null;
            }

            return {
                slot: mainConfig,
                accountLimit: this.accountWideLimit(
                    byokParameter?.configValue as BYOKConfig | null | undefined,
                    mainConfig,
                ),
            };
        } catch (error) {
            this.logger.warn({
                message:
                    '[BYOK-CONCURRENCY-GATE] failed to resolve BYOK config, proceeding without gate',
                context: ByokConcurrencyGateService.name,
                metadata: {
                    jobId: job.id,
                    organizationId: organizationAndTeamData.organizationId,
                    error:
                        error instanceof Error ? error.message : String(error),
                },
            });

            return null;
        }
    }

    /**
     * The review mode and the repository's model this job's review runs on, as
     * far as the gate can tell before the pipeline: the mode the command asked
     * for, else the one set globally or on the repository, and the
     * repository's model. A mode or model set only on a directory or in
     * kodus-config.yml needs the PR's files and is not seen here; the per-call
     * limiter still applies the real model's limit.
     */
    private async reviewRoute(job: IWorkflowJob): Promise<{
        heavy: boolean;
        byokModelId?: string;
        byokModel?: string;
    }> {
        const payload = (job.payload ?? {}) as Record<string, any>;
        const codeManagementPayload = payload.codeManagementPayload ?? {};
        const requested = codeManagementPayload.requestedReviewMode as
            RequestedReviewMode | undefined;
        const teamId = job.organizationAndTeamData?.teamId;
        if (!this.parametersService || !teamId) {
            return { heavy: isHeavyReview(requested, undefined) };
        }

        const platformType = payload.platformType as PlatformType;
        let repositoryId: string | undefined;
        try {
            repositoryId = getMappedPlatform(platformType)?.mapRepository({
                payload:
                    platformType === PlatformType.BITBUCKET
                        ? stripCurlyBracesFromUUIDs(codeManagementPayload)
                        : codeManagementPayload,
            })?.id;
        } catch {
            // An unmappable payload gates on the global config.
        }

        // A config that cannot be read gates on the command's mode alone,
        // rather than dropping the gate.
        const parameter = await this.parametersService
            .findOne({
                configKey: ParametersKey.CODE_REVIEW_CONFIG,
                team: { uuid: teamId },
                active: true,
            })
            .catch((error) => {
                this.logger.warn({
                    message:
                        '[BYOK-CONCURRENCY-GATE] failed to read the code review config, gating on the requested mode',
                    context: ByokConcurrencyGateService.name,
                    metadata: {
                        jobId: job.id,
                        organizationId:
                            job.organizationAndTeamData?.organizationId,
                        teamId,
                        error:
                            error instanceof Error
                                ? error.message
                                : String(error),
                    },
                });
                return null;
            });
        const globalConfig = parameter?.configValue?.configs ?? {};
        const repoConfig =
            (repositoryId !== undefined &&
                parameter?.configValue?.repositories?.find(
                    (repo) => String(repo.id) === String(repositoryId),
                )?.configs) ||
            {};

        return {
            heavy: isHeavyReview(
                requested,
                repoConfig.reviewMode ?? globalConfig.reviewMode,
            ),
            byokModelId: repoConfig.byokModelId,
            byokModel: repoConfig.byokModel,
        };
    }

    private buildScopeKey(
        job: IWorkflowJob,
        slotConfig: MainByokSlotConfig,
    ): string {
        // Account-scoped, not model-scoped: the same provider account reached
        // through a different alias/model must contend on ONE slot set. The
        // per-call limiter states its own intent — limits are "account-wide
        // rather than call-type-specific" (byok-limiter.ts) — and a per-model
        // slot key let a repo override or a heavy-mode alias bypass the gate
        // entirely by resolving to a different model (#2234). The resolved
        // slot supplies the account identity; neither the model nor its own
        // limit sizes the shared set (accountWideLimit).
        return [
            'byok-concurrency',
            job.organizationAndTeamData?.organizationId || 'global',
            slotConfig.provider,
            this.accountFingerprint(slotConfig),
            slotConfig.baseURL || '',
        ].join('::');
    }

    /** The provider account's identity: provider + key ciphertext + baseURL —
     *  the same tuple the scope key carries, hashed so the slot set's key
     *  never shows the account's raw material. */
    private accountFingerprint(slot: MainByokSlotConfig): string {
        return createHash('sha256')
            .update(
                [slot.provider, slot.apiKey, slot.baseURL || ''].join('::'),
            )
            .digest('hex')
            .slice(0, 16);
    }

    /**
     * The size of the account's slot set: the maximum `maxConcurrentRequests`
     * across every model that resolves to the SAME provider account as
     * `slot` (same fingerprint). The slot set is shared by every alias of the
     * account, so sizing it by the routed model alone let a high-limit alias
     * occupy every slot while a low-limit alias's jobs deferred until they
     * exhausted the gate and failed terminally. Each model's own limit is
     * still enforced on its calls by the per-call limiter; this only sizes
     * the shared admission set — its total is the account's largest configured
     * limit, never more.
     */
    private accountWideLimit(
        config: BYOKConfig | null | undefined,
        slot: MainByokSlotConfig,
    ): number {
        let limit = slot.maxConcurrentRequests ?? 0;
        if (!isByokConfig(config)) {
            return limit;
        }
        const target = this.accountFingerprint(slot);
        for (const model of config.models ?? []) {
            const candidate = resolveModelSlot(config, model?.id);
            if (!candidate || this.accountFingerprint(candidate) !== target) {
                continue;
            }
            const candidateLimit = candidate.maxConcurrentRequests ?? 0;
            if (candidateLimit > limit) {
                limit = candidateLimit;
            }
        }
        return limit;
    }

    private getDeferredCount(job: IWorkflowJob): number {
        const currentValue = (job.metadata as Record<string, unknown> | null)
            ?.byokConcurrencyGate as { deferredCount?: unknown } | undefined;

        return typeof currentValue?.deferredCount === 'number'
            ? currentValue.deferredCount
            : 0;
    }

    /**
     * Whether a review is queued in this org (#3192 review): a scan yields
     * to reviews, so before a scan takes a slot it checks for any PENDING review
     * job (CODE_REVIEW / CLI_CODE_REVIEW). A queued review will want a slot —
     * gated or not — so its existence is the yield signal. Two type-scoped
     * existence queries keep the check bounded no matter how many other PENDING
     * jobs the org has. Fails open (false) on a query error, matching the gate's
     * other error paths: the scan proceeds rather than the gate silently
     * swallowing it.
     */
    private async hasWaitingReview(job: IWorkflowJob): Promise<boolean> {
        const organizationId = job.organizationAndTeamData?.organizationId;
        if (!organizationId) {
            return false;
        }
        try {
            for (const workflowType of [
                WorkflowType.CODE_REVIEW,
                WorkflowType.CLI_CODE_REVIEW,
            ]) {
                const { data } = await this.jobRepository.findMany({
                    status: JobStatus.PENDING,
                    workflowType,
                    organizationId,
                    limit: 1,
                });
                if (data.length > 0) {
                    return true;
                }
            }
            return false;
        } catch (error) {
            this.logger.warn({
                message:
                    '[BYOK-CONCURRENCY-GATE] failed to check for waiting reviews, scan proceeds',
                context: ByokConcurrencyGateService.name,
                metadata: {
                    jobId: job.id,
                    organizationId,
                    error:
                        error instanceof Error ? error.message : String(error),
                },
            });
            return false;
        }
    }

    private calculateDelayMs(deferredCount: number): number {
        return Math.min(
            ByokConcurrencyGateService.BASE_DELAY_MS *
                2 ** Math.max(0, deferredCount - 1),
            ByokConcurrencyGateService.MAX_DELAY_MS,
        );
    }
}
