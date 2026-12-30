import { isCloudTarget } from '../domain/cloud-target';
import { isUnusableAnswer } from './model-answer';
import { CloudConnections } from './cloud-connections';
import { reviewInventory } from './inventory-review';
import { triageCloud } from './cloud-triage';
import {
    buildChainVerifyPrompt,
    chainFiles,
    CHAIN_VERIFY_SYSTEM_PROMPT,
    afterTheHole,
    chainEvidence,
    testChains,
    proposeChains,
} from './attack-chains';
import {
    checksOf,
    classCoverage,
    notExaminedAreas,
    unitsPartlyRead,
} from '../domain/coverage-gaps';
import { mergeRefuted } from '../domain/refuted-findings';
import { parseStagedListing } from '../domain/coverage-ledger';
import { stampOf, type CodeStamp } from '../domain/proof-age';
import type { AccountSummary, AttackChain } from '../domain/application-report';
import { resourceUsage } from './resource-usage';
import { sweepSecrets, withSecrets, type Sweep } from './secret-sweep';
import { cloudFactsByFile } from '../domain/cloud-facts';
import { maskCredentials } from '../domain/credential-shapes';
import { reviewInstructions, sampleForReport } from './instruction-review';
import { selected, selection } from '../domain/scan-analyses';
import { buildReport, readContext, withOwnerOf } from './application-context';
import { packageReach } from './package-reach';
import { DecisionLog } from './decision-log';
import { ThreatModels } from './threat-models';
import {
    calibrateSeverity,
    fingerprintOf,
    ownFingerprintOf,
} from '../domain/finding-fingerprint';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { AdvisoryMonitorModel } from '../infrastructure/advisory-monitor.model';
import { monitorKey } from '../domain/advisory-monitor-key';

import { createLogger } from '@libs/core/log/logger';
import { PlatformType } from '@libs/core/domain/enums';
import { IJobProcessorService } from '@libs/core/workflow/domain/contracts/job-processor.service.contract';
import {
    IWorkflowJobRepository,
    WORKFLOW_JOB_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/workflow-job.repository.contract';
import {
    IJobQueueService,
    JOB_QUEUE_SERVICE_TOKEN,
} from '@libs/core/workflow/domain/contracts/job-queue.service.contract';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import { HandlerType } from '@libs/core/workflow/domain/enums/handler-type.enum';
import { ErrorClassification } from '@libs/core/workflow/domain/enums/error-classification.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    ISandboxLeaseManager,
    SANDBOX_LEASE_MANAGER_TOKEN,
} from '@libs/sandbox/domain/contracts/sandbox-lease-manager.contract';
import { buildGitAuthHeader } from '@libs/sandbox/infrastructure/providers/git-auth-header';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import { PricingResolver } from '@libs/analytics/application/use-cases/usage/pricing-resolver';
import { SpendLimitConfigService } from '@libs/analytics/application/spend-limit/spend-limit-config.service';
import {
    IIssuesService,
    ISSUES_SERVICE_TOKEN,
} from '@libs/issues/domain/contracts/issues.service.contract';
import { normalizeScanPath } from '@libs/issues/domain/scan-fingerprint';
import {
    IKodyIssuesManagementService,
    KODY_ISSUES_MANAGEMENT_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/KodyIssuesManagement.contract';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import { raceWithAbortSignal } from '@libs/core/workflow/infrastructure/abort-signal-race';
import { isSlicePreemptedError } from '@libs/core/workflow/domain/errors/slice-preempted.error';
import { extractProviderMessage } from '@libs/llm/review-error-diagnostics';

import { ScanBudgetMeter, validateBudget } from '../domain/budget-meter';
import {
    ScanExaminedClass,
    ScanFinding,
    ScanReportedFinding,
    ScanUnitProgress,
    SecurityScanOutcomeCounts,
    SecurityScanRecord,
    SecurityScanSpend,
    SecurityScanStatus,
} from '../domain/security-scan.types';
import type { VulnClass } from '../domain/surface/surface.types';
import {
    ISecurityScanRepository,
    SECURITY_SCAN_REPOSITORY_TOKEN,
} from '../infrastructure/security-scan.repository';
import { DataManifestRecorder, providerHost } from '../domain/data-manifest';
import {
    SecurityScanEngine,
    type SecurityScanEngineParams,
    type SecurityScanModel,
} from './security-scan-engine';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { LinkedRepositories, sameContractRepo } from './linked-repositories';
import {
    boundedEnvInt,
    huntsRuleAbuse,
    LENS_PASSES,
    SCAN_MAX_UNITS,
} from '../domain/env-limits';
import {
    lastScanCostHistory,
    lensRunsOf,
    type LensCostHistory,
} from '../domain/plan-forecast';
import { mergeTrace } from '../domain/lens-trace';
import {
    consolidateOpenIssues,
    occurrenceOf,
    rootCauseCallOn,
} from './scan-consolidation';
import { LLM } from '@libs/llm/llm';
import { runWithUsageMeter } from '@libs/llm/usage-meter';
import { ScanOwnerResolver } from './scan-owner-resolver';
import { compareAgents } from './agent-changes';
import { compareReports } from './report-since';
import { resolveScanModel, SCAN_NEEDS_BYOK_MESSAGE } from './scan-model';
import {
    SCAN_HEAD_UNREADABLE_MESSAGE,
    SCAN_MOSTLY_FAILED_MESSAGE,
    SCAN_NO_AREA_EXAMINED_MESSAGE,
    SCAN_NO_PROGRESS_MESSAGE,
    ScanFailure,
    scanProviderStoppedMessage,
} from '../domain/scan-failure';

const logger = createLogger('SecurityScanJobProcessor');

/**
 * The E2B sandbox lives at most 35 minutes and the job is cut at 34: stop
 * starting lenses at 20, cut the ones still running at 26, leaving room for a
 * reproduction test whose install is capped at 5 minutes. A lens takes three
 * to four minutes with its check: cut at 20, the ones in flight were paid for
 * and lost at the end of every slice.
 */
export const SCAN_SLICE_MS = 20 * 60 * 1000;
export const SCAN_SLICE_CUT_MS = 26 * 60 * 1000;

/**
 * How long a job's claim on its scan holds: past the longest a job runs (a
 * slice and its setup), so a claim outlives only a job that died.
 */
const SCAN_JOB_LEASE_MS = 40 * 60 * 1000;
const LEASE_TTL_MS = 34 * 60 * 1000;
export { SCAN_MAX_UNITS };

/**
 * The most units one job starts. A job is a bounded piece of a scan: a
 * crash loses little, and other repositories' scans queue in between.
 */
export const SCAN_UNITS_PER_JOB = boundedEnvInt(
    'API_SECURITY_SCAN_UNITS_PER_JOB',
    24,
    1,
    500,
);

export interface SecurityScanJobPayload {
    scanId: string;
    organizationAndTeamData: OrganizationAndTeamData;
}

@Injectable()
export class SecurityScanJobProcessor implements IJobProcessorService {
    /** What each running scan has sent to the model so far (this job's). */
    private readonly manifests = new WeakMap<
        SecurityScanRecord,
        DataManifestRecorder
    >();

    /** The scan's data record as it stands, for a write that carries it. */
    private manifestOf(
        scan: SecurityScanRecord,
        spend?: { inputTokens?: number },
    ): { dataManifest: NonNullable<SecurityScanRecord['dataManifest']> } | {} {
        const recorder = this.manifests.get(scan);
        return recorder
            ? {
                  dataManifest: recorder.snapshot(
                      spend?.inputTokens ?? scan.spend?.inputTokens ?? 0,
                  ),
              }
            : {};
    }

    constructor(
        @Inject(WORKFLOW_JOB_REPOSITORY_TOKEN)
        private readonly jobRepository: IWorkflowJobRepository,
        @Inject(JOB_QUEUE_SERVICE_TOKEN)
        private readonly jobQueue: IJobQueueService,
        @Inject(SECURITY_SCAN_REPOSITORY_TOKEN)
        private readonly scans: ISecurityScanRepository,
        @Inject(SANDBOX_LEASE_MANAGER_TOKEN)
        private readonly leaseManager: ISandboxLeaseManager,
        private readonly codeManagementService: CodeManagementService,
        private readonly permissionValidationService: PermissionValidationService,
        private readonly pricingResolver: PricingResolver,
        private readonly spendLimitConfig: SpendLimitConfigService,
        @Inject(ISSUES_SERVICE_TOKEN)
        private readonly issuesService: IIssuesService,
        @Inject(KODY_ISSUES_MANAGEMENT_SERVICE_TOKEN)
        private readonly kodyIssuesManagement: IKodyIssuesManagementService,
        private readonly linkedRepositories?: LinkedRepositories,
        private readonly cloudConnections?: CloudConnections,
        @Optional()
        @InjectModel(AdvisoryMonitorModel.name)
        private readonly advisoryMonitors?: Model<AdvisoryMonitorModel>,
        @Optional()
        private readonly threatModels?: ThreatModels,
        @Optional()
        private readonly decisions?: DecisionLog,
    ) {}

    /** Writes each cloud account's outcome to the scan as its read records it. */
    private recordAccount(uuid: string, jobId: string) {
        return (account: AccountSummary) =>
            this.scans.recordCloudAccount(uuid, jobId, {
                connectionId: account.connectionId,
                name: account.name,
                status: account.status,
                ...((account.cause ?? account.signIn) && {
                    cause: account.cause ?? account.signIn,
                }),
                ...(account.stage && { stage: account.stage }),
                ...(account.error && { error: account.error }),
                at: new Date().toISOString(),
            });
    }

    /**
     * The team lets this repository's packages be looked up on OSV.dev.
     * 'unknown' when the setting could not be read: the report then says the
     * lookup failed, not that it is off, since the fix differs.
     */
    private async osvAllowed(
        scan: SecurityScanRecord,
    ): Promise<boolean | 'unknown'> {
        if (scan.analyses && !scan.analyses.includes('supply')) return false;
        try {
            return !!(await this.advisoryMonitors?.exists({
                _id: monitorKey(scan),
            }));
        } catch {
            return 'unknown';
        }
    }

    /**
     * A finished scan is the new package list: its advisories are read with
     * their details within the minute, alerts on or off. Only where the team
     * already lets its packages be looked up.
     */
    private async queueAdvisoryCheck(scan: SecurityScanRecord) {
        if (!scan.analyses?.includes('supply')) return;
        await this.advisoryMonitors
            ?.updateOne(
                { _id: monitorKey(scan) },
                { $set: { nextCheck: new Date(0) }, $unset: { claim: 1 } },
            )
            .exec()
            .catch(() => undefined);
    }

    async process(jobId: string, signal?: AbortSignal): Promise<void> {
        const job = await this.jobRepository.findOne(jobId);
        if (!job) {
            throw new Error(`Job ${jobId} not found`);
        }
        const payload = job.payload as unknown as SecurityScanJobPayload;
        const scan = payload?.scanId
            ? await this.scans.findById(payload.scanId)
            : null;
        if (!scan) {
            await this.markFailed(jobId, new Error('Security scan not found'));
            return;
        }
        if (
            scan.status !== SecurityScanStatus.QUEUED &&
            scan.status !== SecurityScanStatus.RUNNING
        ) {
            await this.markCompleted(jobId, { skipped: scan.status });
            return;
        }

        const active = [SecurityScanStatus.QUEUED, SecurityScanStatus.RUNNING];
        let releaseLease: (() => Promise<void>) | undefined;
        // What the slice spent, so a failure records it too: units write
        // spend as they land, and what was spent since the last one would
        // be lost.
        let sliceMeter: ScanBudgetMeter | undefined;
        let outcome: Record<string, unknown>;
        try {
            // Inside the try: a failure here fails the scan, instead of
            // leaving it queued (and its repository locked) until it goes
            // stale.
            await this.jobRepository.update(jobId, {
                status: JobStatus.PROCESSING,
                startedAt: new Date(),
                currentStage: 'SCANNING',
            });
            // One job runs a scan at a time: a redelivered job beside its
            // continuation, or a scan failed as stale since it was read,
            // never runs.
            const claimed = await this.scans.claim(
                scan.uuid,
                jobId,
                SCAN_JOB_LEASE_MS,
            );
            if (!claimed) {
                await this.markCompleted(jobId, {
                    skipped: 'not active, or another job runs it',
                });
                return;
            }
            if (!scan.startedAt) {
                scan.startedAt = new Date().toISOString();
                await this.ownedUpdate(scan, jobId, {
                    startedAt: scan.startedAt,
                });
            }
            outcome = await raceWithAbortSignal(
                this.runSlice(
                    scan,
                    jobId,
                    payload.organizationAndTeamData,
                    signal,
                    (release) => (releaseLease = release),
                    (meter) => (sliceMeter = meter),
                ),
                signal,
            );
        } catch (error) {
            if (isSlicePreemptedError(error)) {
                logger.warn({
                    message: `Security scan ${scan.uuid} slice preempted`,
                    context: SecurityScanJobProcessor.name,
                    error,
                    metadata: {
                        scanId: scan.uuid,
                        organizationId: scan.organizationId,
                        repositoryId: scan.repository.id,
                    },
                });
                if (sliceMeter) {
                    await this.scans.update(
                        scan.uuid,
                        {
                            spend: sliceMeter.committedSpend(),
                            ...this.manifestOf(
                                scan,
                                sliceMeter.committedSpend(),
                            ),
                        },
                        undefined,
                        {
                            statuses: active,
                            ownedBy: jobId,
                            orUnowned: true,
                        },
                    );
                }
                throw error;
            }

            logger.error({
                message: `Security scan ${scan.uuid} failed`,
                context: SecurityScanJobProcessor.name,
                error,
                metadata: {
                    scanId: scan.uuid,
                    organizationId: scan.organizationId,
                    repositoryId: scan.repository.id,
                },
            });
            // A scan another process ended (completed, or failed as stale),
            // or another job now runs, keeps the state it has.
            await this.scans.update(
                scan.uuid,
                {
                    status: SecurityScanStatus.FAILED,
                    error: scanErrorMessage(error),
                    finishedAt: new Date().toISOString(),
                    // Requests still in flight may be billed yet: charged
                    // at their reservation.
                    ...(sliceMeter
                        ? { spend: sliceMeter.committedSpend() }
                        : {}),
                    ...this.manifestOf(scan, sliceMeter?.committedSpend()),
                },
                undefined,
                { statuses: active, ownedBy: jobId, orUnowned: true },
            );
            await this.markFailed(jobId, error);
            return;
        } finally {
            try {
                await releaseLease?.();
            } catch {
                // The reaper kills a sandbox whose cleanup failed.
            }
        }
        // The slice is done (completed, or its continuation queued): a failure
        // to record the job must not fail the scan.
        await this.markCompleted(jobId, outcome).catch((error) =>
            logger.warn({
                message: `Security scan job ${jobId} ran but could not be marked completed`,
                context: SecurityScanJobProcessor.name,
                error,
                metadata: {
                    scanId: scan.uuid,
                    organizationId: scan.organizationId,
                    teamId: scan.teamId,
                    repositoryId: scan.repository.id,
                },
            }),
        );
    }

    /**
     * A write that lands only while this job still runs the scan: a job that
     * lost it (timed out, failed, its claim taken) changes nothing, and is
     * told so.
     */
    private async attackChains(
        engine: SecurityScanEngine,
        scan: SecurityScanRecord,
        report: NonNullable<SecurityScanRecord['applicationReport']>,
        findings: ScanReportedFinding[],
        run: {
            sandbox: SandboxInstance;
            model: SecurityScanModel;
            meter: ScanBudgetMeter;
            signal?: AbortSignal;
            recorder?: DataManifestRecorder;
        },
    ): ReturnType<typeof testChains> {
        const seen = new Set<string>();
        const unique = findings.filter((f) => {
            const key =
                f.fingerprint ?? `${f.filePath}:${f.startLine}:${f.title}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        const scope = {
            organizationId: scan.organizationId,
            teamId: scan.teamId,
            repositoryId: scan.repository.id,
        };
        const proposed = await runWithUsageMeter(
            run.meter,
            () =>
                proposeChains({
                    report,
                    findings: unique,
                    repositoryId: scan.repository.id,
                    policies: scan.businessPolicies,
                    slot: run.model.slot!,
                    organizationId: scan.organizationId,
                    signal: run.signal,
                }),
            scope,
        );
        const params = {
            ...scope,
            repositoryFullName: scan.repository.fullName,
            sandbox: run.sandbox,
            dataManifest: run.recorder,
            model: run.model,
            meter: run.meter,
            signal: run.signal,
            maxUnits: 0,
            reproduce: false,
        } as SecurityScanEngineParams;
        const after = afterTheHole(
            chainEvidence(report, unique, scan.repository.id),
            unique,
        );
        return testChains(
            // First: it is the one asked when the limit is near.
            after ? [after, ...proposed] : proposed,
            (chain) => {
                run.signal?.throwIfAborted();
                return engine
                    .verifyChain(
                        params,
                        chainFiles(chain),
                        CHAIN_VERIFY_SYSTEM_PROMPT,
                        buildChainVerifyPrompt(chain),
                    )
                    .catch(() => undefined);
            },
            () => run.meter.isExhausted(),
        );
    }

    /**
     * What this repository's last scans of this model spent per lens run, all
     * in (the median and the largest), for the forecast of a plan made now
     * and for the forecast as the scan runs. Advice: a read that fails gives
     * none.
     */
    private async lastLensCosts(
        scan: SecurityScanRecord,
        repositoryKey: { platform: string; host: string; id: string },
        model: { modelName: string },
    ): Promise<LensCostHistory> {
        try {
            const recent = await this.scans.findRecent(
                scan.organizationId,
                [repositoryKey],
                6,
            );
            return lastScanCostHistory(
                recent
                    .filter((r) => r.uuid !== scan.uuid)
                    .map((r) => ({
                        modelName: r.modelName,
                        forecast: r.coverage?.forecast,
                    })),
                model.modelName,
                true,
            );
        } catch {
            return {};
        }
    }

    /** The writes of one running scan, one after another. */
    private readonly writes = new WeakMap<
        SecurityScanRecord,
        Promise<unknown>
    >();

    /**
     * Units write at the same time. The data record is read inside the turn
     * of each write, so a later write never carries a smaller record than an
     * earlier one.
     */
    private inTurn<T>(
        scan: SecurityScanRecord,
        write: () => Promise<T>,
    ): Promise<T> {
        const turn = (this.writes.get(scan) ?? Promise.resolve()).catch(
            () => undefined,
        );
        const run = turn.then(write);
        this.writes.set(scan, run);
        return run;
    }

    private async ownedUpdate(
        scan: SecurityScanRecord,
        jobId: string,
        changes: Parameters<ISecurityScanRepository['update']>[1],
    ): Promise<void> {
        const written = await this.inTurn(scan, () =>
            this.scans.update(
                scan.uuid,
                // Every write of the scan carries what it has sent so far, so
                // a stopped or failed scan keeps its record.
                this.manifests.has(scan)
                    ? { ...changes, ...this.manifestOf(scan, changes.spend) }
                    : changes,
                undefined,
                {
                    statuses: [
                        SecurityScanStatus.QUEUED,
                        SecurityScanStatus.RUNNING,
                    ],
                    ownedBy: jobId,
                },
            ),
        );
        if (!written) {
            throw new Error(
                `Security scan ${scan.uuid} is no longer run by job ${jobId}`,
            );
        }
    }

    private async runSlice(
        scan: SecurityScanRecord,
        jobId: string,
        orgTeam: OrganizationAndTeamData,
        signal: AbortSignal | undefined,
        onLease: (release: () => Promise<void>) => void,
        onMeter: (meter: ScanBudgetMeter) => void = () => undefined,
    ): Promise<Record<string, unknown>> {
        const sliceStartedAt = Date.now();
        // A scan's later jobs add to the record its earlier jobs wrote.
        const recorder = DataManifestRecorder.from(scan.dataManifest);
        this.manifests.set(scan, recorder);

        const { code, inventory } = selection(scan);
        const prepareModel = async () => {
            const { model, rates } = await resolveScanModel({
                organizationAndTeamData: orgTeam,
                permissionValidationService: this.permissionValidationService,
                pricingResolver: this.pricingResolver,
                pricingOverrides: (
                    await this.spendLimitConfig.getConfig(orgTeam)
                )?.modelPricing,
                modelId: scan.modelId,
            });

            // The organization's model may have been disconnected since the start.
            if (!model.slot) {
                throw new ScanFailure(SCAN_NEEDS_BYOK_MESSAGE);
            }
            // Priced at start, the model may have lost its price since: a USD cap
            // it cannot compute would never stop the scan.
            const budgetError = validateBudget(scan.budget, !!rates);
            if (budgetError) {
                throw new ScanFailure(budgetError);
            }
            // The lenses stop short of the limit by a small reserve: the end of
            // the scan folds duplicate issues within the rest of it, so a scan
            // stopped by its limit still folds them, and the limit still holds.
            const meter = new ScanBudgetMeter(
                code ? withFoldingReserve(scan.budget) : scan.budget,
                rates,
                carriedSpend(scan),
                model.contextWindowTokens,
            );
            // On record before each request leaves: a worker that dies with
            // requests in flight leaves them charged to the next slice.
            meter.beforeEachRequest((committed) =>
                this.scans.raiseCommittedSpend(
                    scan.uuid,
                    committed,
                    jobId,
                    meter.snapshot(),
                ),
            );
            onMeter(meter);
            recorder.setModel(providerHost(model.slot), model.modelName);

            return { model, rates, meter };
        };
        type Report = NonNullable<SecurityScanRecord['applicationReport']>;
        // The report as this job last stored it: what a later write builds on.
        let storedReport: Report | undefined;
        const analyze = async (
            report: Report | undefined,
            model: SecurityScanModel,
            meter: ScanBudgetMeter,
        ) => {
            if (!report || report.review || report.reviewSkipped) return true;
            if (!model.slot) throw new ScanFailure(SCAN_NEEDS_BYOK_MESSAGE);
            const slot = model.slot;
            let review: Report['review'];
            const failuresBefore = meter.providerFailures;
            try {
                review = await runWithUsageMeter(
                    meter,
                    () =>
                        reviewInventory(
                            report,
                            selected(scan),
                            slot,
                            scan.organizationId,
                            signal,
                        ),
                    {
                        organizationId: scan.organizationId,
                        teamId: scan.teamId,
                        repositoryId: scan.repository.id,
                    },
                );
            } catch (error) {
                signal?.throwIfAborted();
                if (meter.providerFailures > failuresBefore) {
                    throw new ScanFailure(
                        'The AI provider was unavailable or rate-limited during inventory review. The collected inventory is saved. Try again later.',
                    );
                }
                if (meter.isExhausted()) {
                    await this.ownedUpdate(scan, jobId, {
                        status: SecurityScanStatus.STOPPED_BY_BUDGET,
                        finishedAt: new Date().toISOString(),
                        spend: meter.committedSpend(),
                    });
                    return false;
                }
                // The written summary is a bonus to a code scan: a model that
                // answers with nothing, or with an answer that does not fit,
                // leaves the inventory without it and the code still read.
                // Anything else stays a failure.
                if (!code || !isUnusableAnswer(error)) throw error;
                logger.warn({
                    message: `Security scan ${scan.uuid} inventory summary not written`,
                    context: SecurityScanJobProcessor.name,
                    error,
                    metadata: { scanId: scan.uuid },
                });
            }
            // The cloud ranking is a bonus: a failure leaves the review and
            // the account findings as they are, and Issues lists them.
            let cloudPriorities: Report['cloudPriorities'];
            if (report.accounts?.some((a) => a.findings.length)) {
                cloudPriorities = await runWithUsageMeter(
                    meter,
                    () =>
                        triageCloud(
                            report.accounts!,
                            scan.businessPolicies,
                            slot,
                            scan.organizationId,
                            signal,
                        ),
                    {
                        organizationId: scan.organizationId,
                        teamId: scan.teamId,
                        repositoryId: scan.repository.id,
                    },
                ).catch((error) => {
                    signal?.throwIfAborted();
                    logger.warn({
                        message: `Security scan ${scan.uuid} cloud ranking not written`,
                        context: SecurityScanJobProcessor.name,
                        error,
                        metadata: { scanId: scan.uuid },
                    });
                    return undefined;
                });
            }
            storedReport = {
                ...report,
                ...(review
                    ? { review }
                    : { reviewSkipped: 'unavailable' as const }),
                ...(cloudPriorities?.length && { cloudPriorities }),
            };
            await this.ownedUpdate(scan, jobId, {
                applicationReport: storedReport,
                spend: meter.committedSpend(),
            });
            return true;
        };
        const finishInventory = async (report: Report, commitSha?: string) => {
            signal?.throwIfAborted();
            if (!scan.applicationReport)
                await this.ownedUpdate(scan, jobId, {
                    applicationReport: report,
                    ...(commitSha && { commitSha }),
                });
            const { model, meter } = await prepareModel();
            if (!(await analyze(report, model, meter)))
                return { stoppedByBudget: true };
            signal?.throwIfAborted();
            const instructionReview = await reviewInstructions({
                scan,
                slot: model.slot,
                meter,
                report,
                signal,
            });
            await this.ownedUpdate(scan, jobId, {
                status: SecurityScanStatus.COMPLETED,
                ...(instructionReview && { instructionReview }),
                finishedAt: new Date().toISOString(),
                spend: meter.committedSpend(),
            });
            await this.queueAdvisoryCheck(scan);
            return { inventory: true, partial: report.partial };
        };
        let linked:
            Awaited<ReturnType<LinkedRepositories['prepare']>> | undefined;
        let scope: Awaited<ReturnType<LinkedRepositories['scope']>> | undefined;
        if (scan.includeLinkedRepositories || scan.contextProfile) {
            if (!this.linkedRepositories)
                throw new ScanFailure(
                    'Linked repository access is unavailable.',
                );
            scope = await this.linkedRepositories.scope(scan);
            if (
                scope &&
                !scope.some((key) => sameContractRepo(key, scan.repository))
            ) {
                throw new ScanFailure(
                    isCloudTarget(scan.repository)
                        ? "The person who started this scan no longer manages this team's cloud connections."
                        : 'The scan owner no longer has access to the selected repository.',
                );
            }
            if (scan.includeLinkedRepositories && !scan.contractReport) {
                linked = await this.linkedRepositories.prepare(
                    scan,
                    scope,
                    signal,
                    recorder,
                );
            }
        }

        if (!code && !inventory)
            return finishInventory(
                scan.applicationReport ??
                    (await buildReport(
                        scan,
                        [],
                        false,
                        signal,
                        this.cloudConnections,
                        undefined,
                        this.recordAccount(scan.uuid, jobId),
                    )),
            );
        const cloneParams = await this.codeManagementService.getCloneParams(
            {
                repository: {
                    id: scan.repository.id,
                    defaultBranch: scan.repository.defaultBranch,
                    fullName: scan.repository.fullName,
                    name:
                        scan.repository.fullName.split('/').pop() ||
                        scan.repository.name,
                },
                organizationAndTeamData: orgTeam,
            },
            scan.repository.platform as PlatformType,
        );
        if (!cloneParams?.url) {
            throw new ScanFailure(
                `Could not resolve how to clone ${scan.repository.fullName}. Check the repository's integration.`,
            );
        }
        const branch = scan.repository.defaultBranch.replace(
            /^refs\/heads\//,
            '',
        );

        const acquired = await this.leaseManager.acquire(
            // org:repo:<slot> — the lease manager's key shape; one key per
            // slice, so a continuation never joins the previous slice's sandbox.
            `${scan.organizationId}:${scan.repository.id}:security-scan-${scan.uuid}-${sliceStartedAt}`,
            'security-scan',
            LEASE_TTL_MS,
            {
                cloneUrl: cloneParams.url,
                authToken: cloneParams.auth?.token || '',
                authUsername: cloneParams.auth?.username,
                branch,
                // A continuation reads the commit the first slice read: its
                // plan, done units and findings belong to that commit.
                ...(scan.commitSha ? { checkoutSha: scan.commitSha } : {}),
                platform: scan.repository.platform as PlatformType,
                sandboxMetadata: { stage: 'security-scan' },
            },
            { signal },
        );
        const sandbox = acquired.sandbox;
        onLease(() => sandbox.cleanup());

        const head = await sandbox
            .run(`git -C ${sandbox.repoDir} rev-parse HEAD`, {
                timeoutMs: 10_000,
            })
            .catch(() => undefined);
        const headSha = head?.stdout?.trim();
        const commitSha = headSha || scan.commitSha;
        // The scan's first job: the one that sets its commit.
        const firstJob = !scan.commitSha;
        // Without the commit, nothing ties the scan to one: its continuations
        // would clone a moving branch, and its plan could not be checked.
        if (firstJob && !headSha) {
            throw new ScanFailure(SCAN_HEAD_UNREADABLE_MESSAGE);
        }
        // A plan carried from an earlier scan holds for the commit it was made
        // at: past it, its done areas say nothing about this code and new
        // files are missing from it, so the repository is mapped again.
        // Only a HEAD actually read can say the branch moved: an unread one
        // keeps the plan.
        const stalePlan =
            firstJob &&
            !!scan.planCommitSha &&
            !!headSha &&
            headSha !== scan.planCommitSha;
        if (stalePlan) {
            // What the plan's areas found and read is of that commit too:
            // neither compared against, sighted nor resolved on this one.
            scan.units = [];
            scan.progress = [];
            scan.reported = [];
            if (scan.coverage) {
                scan.coverage = {
                    ...scan.coverage,
                    inheritedExaminedByClass: [],
                };
            }
        }
        // Every file of the checkout, once per job: the inventory shows what
        // it found and the secrets lens judges each place.
        let swept: Promise<Sweep> | undefined;
        const sweep = () => (swept ??= sweepSecrets(sandbox, signal));
        const applicationReport =
            scan.contextProfile && !scan.applicationReport
                ? await buildReport(
                      scan,
                      [
                          ...(!inventory
                              ? []
                              : [
                                    await (async () => {
                                        const read = await readContext(
                                            sandbox,
                                            {
                                                id: scan.repository.id,
                                                platform:
                                                    scan.repository.platform,
                                                host: scan.repository.host,
                                                fullName:
                                                    scan.repository.fullName,
                                            },
                                            signal,
                                            scan.analyses,
                                            recorder,
                                        );
                                        // Owners of the places the sweep adds too.
                                        return withOwnerOf(
                                            withSecrets(read, await sweep()),
                                            read,
                                        );
                                    })(),
                                ]),
                          ...(linked?.sources ?? []),
                      ],
                      linked?.partial ?? false,
                      signal,
                      this.cloudConnections,
                      inventory ? await this.osvAllowed(scan) : false,
                      this.recordAccount(scan.uuid, jobId),
                  )
                : undefined;
        // What moved since the last completed scan, compared only where both
        // read the area in full. A failed lookup leaves the report without it.
        if (applicationReport)
            await compareReports(this.scans, scan, applicationReport).catch(
                () => signal?.throwIfAborted(),
            );
        // What changed in the repository's agents since that same scan (or the
        // nearest one before it that read them in full), so a report has one
        // baseline. A failed lookup only leaves the list without it.
        if (applicationReport)
            await compareAgents(this.scans, scan, applicationReport).catch(() =>
                signal?.throwIfAborted(),
            );
        // Where the repository's code names the resources the account read
        // found: read here, while the checkout is at hand.
        if (applicationReport?.accounts?.length)
            await resourceUsage(sandbox, applicationReport.accounts, signal);
        // Where the code uses each package with advisories, the same way.
        if (applicationReport)
            await packageReach(
                sandbox,
                applicationReport.sources.find(
                    (s) =>
                        s.repository.id === scan.repository.id &&
                        s.repository.host === scan.repository.host,
                ),
                signal,
            );
        if (!code)
            return finishInventory(
                applicationReport ?? scan.applicationReport,
                commitSha,
            );
        const contractReport =
            linked &&
            (await this.linkedRepositories.compare(
                scan,
                sandbox,
                linked,
                signal,
                recorder,
            ));
        if (
            (commitSha && commitSha !== scan.commitSha) ||
            stalePlan ||
            applicationReport ||
            contractReport
        ) {
            await this.ownedUpdate(scan, jobId, {
                ...(commitSha ? { commitSha } : {}),
                ...(applicationReport && { applicationReport }),
                ...(contractReport && { contractReport }),
                ...(stalePlan
                    ? {
                          units: [],
                          progress: [],
                          reported: [],
                          ...(scan.coverage && { coverage: scan.coverage }),
                      }
                    : {}),
            });
        }

        const { model, rates, meter } = await prepareModel();
        if (
            !(await analyze(
                applicationReport ?? scan.applicationReport,
                model,
                meter,
            ))
        )
            return { stoppedByBudget: true };
        const repositoryKey = {
            platform: scan.repository.platform,
            host: scan.repository.host ?? '',
            id: scan.repository.id,
        };
        const owners = new ScanOwnerResolver(sandbox, {
            cloneUrl: cloneParams.url,
            branch,
            authHeader: cloneParams.auth?.token
                ? buildGitAuthHeader(
                      scan.repository.platform as PlatformType,
                      cloneParams.auth.token,
                      cloneParams.auth.username,
                  )
                : undefined,
        });
        // Before the engine runs any repository code in this sandbox.
        await owners.prepareHistory();

        const counts: SecurityScanOutcomeCounts = {
            created: scan.outcome?.created ?? 0,
            stillOpen: scan.outcome?.stillOpen ?? 0,
            reopened: scan.outcome?.reopened ?? 0,
            dismissed: scan.outcome?.dismissed ?? 0,
            resolved: scan.outcome?.resolved ?? 0,
            refuted: scan.outcome?.refuted ?? 0,
        };

        // Only this job writes the scan's progress while it runs, so it is
        // tracked here instead of re-read from the document after every area.
        const unitStates = new Map(scan.progress.map((p) => [p.unitId, p]));
        const stateCounts = new Map<ScanUnitProgress['state'], number>();
        const tally = (state: ScanUnitProgress['state'], by: number) =>
            stateCounts.set(state, (stateCounts.get(state) ?? 0) + by);
        unitStates.forEach((p) => tally(p.state, 1));
        const countIn = (state: ScanUnitProgress['state']) =>
            stateCounts.get(state) ?? 0;
        let liveCoverage = scan.coverage;

        // Whether this slice made (or grew) the plan: progress of its own.
        let planned = false;
        // Fingerprints already in the scan's reported list.
        let sampledFindings = sampleForReport(scan, scan.reported ?? []);
        const onRecord = new Set(
            (scan.reported ?? [])
                .map((r) => r.fingerprint)
                .filter((fp): fp is string => !!fp),
        );
        // Renews the job's lease, or throws when it no longer runs the scan.
        const stillOwned = async () => {
            signal?.throwIfAborted();
            if (
                !(await this.scans.claim(scan.uuid, jobId, SCAN_JOB_LEASE_MS))
            ) {
                throw new Error(
                    `Security scan ${scan.uuid} is no longer run by job ${jobId}`,
                );
            }
        };
        // The auditors may read the linked repositories the owner can: the
        // other side of this code's boundaries, in whatever stack it is.
        const linkedRepoAccess =
            scan.includeLinkedRepositories && this.linkedRepositories
                ? await this.linkedRepositories.access(
                      scan,
                      scope,
                      sandbox,
                      signal,
                  )
                : undefined;
        const engine = new SecurityScanEngine();
        // What this job reported, beside what earlier jobs of the scan did.
        const jobReported: ScanReportedFinding[] = [];
        const result = await engine.run({
            dataManifest: recorder,
            organizationId: scan.organizationId,
            teamId: scan.teamId,
            repositoryId: scan.repository.id,
            repositoryFullName: scan.repository.fullName,
            sandbox,
            linkedRepoAccess,
            model,
            meter,
            signal,
            startUntil: sliceStartedAt + SCAN_SLICE_MS,
            deadlineAt: sliceStartedAt + SCAN_SLICE_CUT_MS,
            investigator: true,
            ruleAbuse: huntsRuleAbuse(),
            maxUnitsPerRun: SCAN_UNITS_PER_JOB,
            maxUnits: SCAN_MAX_UNITS,
            units: scan.units,
            progress: scan.progress,
            reported: scan.reported,
            identify: (finding) => ownFingerprintOf(scan, finding),
            mode: scan.mode ?? 'full',
            // Read whenever a plan is made: a continuation holds its plan.
            coverage:
                scan.mode === 'incremental' && (firstJob || !scan.units?.length)
                    ? await this.scans.findCoverage(
                          scan.organizationId,
                          repositoryKey,
                      )
                    : undefined,
            // The same bug found again keeps the issue it is, whichever
            // place this scan's dedup would keep.
            known: (
                await this.issuesService.findOpenScanFindings({
                    organizationId: scan.organizationId,
                    repositoryPlatform: scan.repository
                        .platform as PlatformType,
                    repositoryHost: scan.repository.host ?? '',
                    repositoryId: scan.repository.id,
                })
            ).map((f) => ({
                ...f,
                vulnerabilityClass: f.vulnerabilityClass as VulnClass,
                severity: f.severity as ScanFinding['severity'],
            })),
            // Read whenever a plan is made or first carried on: the scan's
            // first job, or any job with no plan stored yet. A continuation
            // holds them in its plan already.
            revisit:
                !firstJob && scan.units?.length
                    ? []
                    : [
                          ...(await this.issuesService.findOpenScanFindingAreas(
                              {
                                  organizationId: scan.organizationId,
                                  repositoryPlatform: scan.repository
                                      .platform as PlatformType,
                                  repositoryHost: scan.repository.host ?? '',
                                  repositoryId: scan.repository.id,
                              },
                          )),
                          // Every credential the sweep found is judged by the
                          // secrets lens, wherever the plan would have looked.
                          ...(await sweep()).map((r) => ({
                              filePath: r.path,
                              vulnerabilityClass: 'secret_identity',
                          })),
                      ],
            cloud: cloudFactsByFile(
                (applicationReport ?? scan.applicationReport)?.accounts,
            ),
            // What is known of the repository, the team's corrections first;
            // a failed read scans as if there were none.
            threatModel: await this.threatModels
                ?.list(scan.organizationId, scan.repository)
                .catch(() => []),
            onUnderstood: async (areas, whole) =>
                this.threatModels?.recordDeduced(
                    scan.organizationId,
                    scan.repository,
                    areas,
                    whole,
                ),
            reproduce: true,
            // The cost of a lens run from what the repository's last scans
            // spent per lens run, when they say; advice, never a failure.
            ...(await (async () => {
                const history = await this.lastLensCosts(
                    scan,
                    repositoryKey,
                    model,
                );
                return {
                    // A carried-on plan keeps the forecast it was made with.
                    lensCostBasis:
                        !scan.units?.length && history.median
                            ? { usdPerLensRun: history.median }
                            : undefined,
                    lensCostHistory: history,
                };
            })()),
            forecast: scan.coverage?.forecast,
            onForecast: async (forecast) => {
                if (liveCoverage) liveCoverage = { ...liveCoverage, forecast };
                await this.ownedUpdate(scan, jobId, {
                    ...(liveCoverage && { coverage: liveCoverage }),
                });
            },
            onPlanned: async (units, languages, forecast) => {
                planned = true;
                // A carried-on plan keeps the areas it already finished, and
                // what they read.
                liveCoverage = {
                    inheritedExaminedByClass:
                        scan.coverage?.inheritedExaminedByClass ?? [],
                    examinedFiles: [],
                    unitsTotal: units.length,
                    unitsDone: countIn('done'),
                    unitsFailed: countIn('failed'),
                    unitsSkippedByBudget: countIn('skipped_budget'),
                    languages,
                    ...(forecast ? { forecast } : {}),
                    ...(scan.coverage?.lensTrace
                        ? { lensTrace: scan.coverage.lensTrace }
                        : {}),
                };
                await this.ownedUpdate(scan, jobId, {
                    units,
                    modelName: model.modelName,
                    coverage: liveCoverage,
                });
            },
            onPlanGrown: async (units) => {
                if (liveCoverage)
                    liveCoverage = {
                        ...liveCoverage,
                        unitsTotal: units.length,
                    };
                await this.ownedUpdate(scan, jobId, {
                    units,
                    ...(liveCoverage && { coverage: liveCoverage }),
                });
            },
            onUnitDone: async (progress, findings, sightedAll, covered) => {
                // Writes nothing once this job lost the scan: timed out (the
                // scan failed, its sandbox gone, the slice still running in
                // the background) or claimed by another job. A later scan
                // may have resolved what this one would reopen.
                await stillOwned();
                // One a finding of this unit is stored as is refreshed by
                // that write, not merely sighted: marked first, the write
                // would read it as a second weakness of this scan.
                const refreshed = new Set(
                    findings.map((f) => f.storedAs).filter(Boolean),
                );
                const sighted = (sightedAll ?? []).filter(
                    (s) => !refreshed.has(s.fingerprint),
                );
                // An earlier finding a unit found again is seen by this scan.
                if (sighted?.length) {
                    // Found again: one resolved since is reopened.
                    const { sighted: stillOpen, reopened } =
                        await this.issuesService.markScanFindingsSeen({
                            organizationId: scan.organizationId,
                            repositoryPlatform: scan.repository
                                .platform as PlatformType,
                            repositoryHost: scan.repository.host ?? '',
                            repositoryId: scan.repository.id,
                            fingerprints: sighted.map((s) => s.fingerprint!),
                            scanId: scan.uuid,
                            foundAgain: true,
                        });
                    counts.reopened += reopened;
                    counts.stillOpen += stillOpen;
                }
                // What this unit concluded, for a later incremental scan.
                if (covered?.length) {
                    await this.scans.recordCoverage(
                        scan.organizationId,
                        repositoryKey,
                        covered.map((entry) => ({
                            ...entry,
                            scanId: scan.uuid,
                            commitSha,
                            modelName: model.modelName,
                        })),
                    );
                }
                for (const finding of findings) {
                    signal?.throwIfAborted();
                    const outcome = await this.storeFinding(
                        scan,
                        finding,
                        commitSha,
                        owners,
                    );
                    // A merged occurrence adds to an issue this scan counted.
                    if (outcome !== 'merged') {
                        counts[
                            outcome === 'still_open' ? 'stillOpen' : outcome
                        ]++;
                    }
                }
                if (findings.length) {
                    // The issues list is cached per organization for 15 minutes.
                    await this.kodyIssuesManagement
                        .clearIssuesCache(scan.organizationId)
                        .catch(() => undefined);
                }
                counts.refuted =
                    (counts.refuted ?? 0) + (progress.refuted ?? 0);
                const earlier = unitStates.get(progress.unitId);
                if (earlier) {
                    tally(earlier.state, -1);
                    unitStates.delete(progress.unitId);
                }
                if (progress.state !== 'pending') {
                    unitStates.set(progress.unitId, progress);
                    tally(progress.state, 1);
                }
                // Live counts for the scans list; the examined files are only
                // settled when the slice ends.
                if (liveCoverage) {
                    liveCoverage = {
                        ...liveCoverage,
                        unitsDone: countIn('done'),
                        unitsFailed: countIn('failed'),
                        unitsSkippedByBudget: countIn('skipped_budget'),
                        examinedByClass: mergeExamined(
                            liveCoverage.examinedByClass ?? [],
                            progress.examinedByClass ?? [],
                        ),
                        examinedFiles: [
                            ...new Set([
                                ...(liveCoverage.examinedFiles ?? []),
                                ...(progress.examinedByClass ?? []).flatMap(
                                    (e) => e.filePaths,
                                ),
                            ]),
                        ],
                    };
                }
                const reported = [
                    // One severity per fingerprint: the places of one issue
                    // all show the issue's, and keep their own as ownSeverity.
                    ...calibrateSeverity(
                        findings.map((f) =>
                            toReported(f, fingerprintOf(scan, f)),
                        ),
                        [...(scan.reported ?? []), ...jobReported],
                    ),
                    // Seen by this scan as much as what it stored: a scan
                    // that carries on this one's plan holds them too,
                    // instead of resolving them in an area it inherits.
                    ...(sighted ?? []).filter((s) => {
                        if (onRecord.has(s.fingerprint!)) return false;
                        onRecord.add(s.fingerprint!);
                        return true;
                    }),
                ];
                jobReported.push(...reported);
                const recorded = await this.inTurn(scan, () =>
                    this.scans.recordUnit(
                        scan.uuid,
                        progress,
                        {
                            spend: meter.snapshot(),
                            outcome: counts,
                            // Once per unit, with the unit's own write.
                            ...this.manifestOf(scan, meter.snapshot()),
                            ...(liveCoverage && { coverage: liveCoverage }),
                        },
                        reported,
                        jobId,
                    ),
                );
                // Cancelled, or lost to another job, since the unit began.
                if (!recorded) {
                    throw new Error(
                        `Security scan ${scan.uuid} is no longer run by job ${jobId}`,
                    );
                }
                if (scan.customInstructions || scan.businessPolicies?.length)
                    sampledFindings = sampleForReport(scan, [
                        ...sampledFindings,
                        ...reported,
                    ]);
            },
        });

        const examined = new Set([
            ...(scan.coverage?.examinedFiles ?? []),
            ...result.examinedFiles,
        ]);
        const coverage = {
            examinedFiles: [...examined],
            examinedByClass: mergeExamined(
                mergeExamined(
                    scan.coverage?.examinedByClass ?? [],
                    [...unitStates.values()].flatMap(
                        (p) => p.examinedByClass ?? [],
                    ),
                ),
                result.examinedByClass,
            ),
            inheritedExaminedByClass:
                scan.coverage?.inheritedExaminedByClass ?? [],
            unitsTotal: result.units.length,
            ...(() => {
                const gaps = notExaminedAreas(result.units, result.progress);
                const byClass = classCoverage(result.units, result.progress);
                return {
                    ...(gaps.total && {
                        notExamined: gaps.areas,
                        notExaminedTotal: gaps.total,
                    }),
                    ...(byClass.length && {
                        byClass,
                        ...checksOf(byClass),
                    }),
                    unitsPartly: unitsPartlyRead(result.units, result.progress),
                };
            })(),
            unitsDone: result.progress.filter((p) => p.state === 'done').length,
            unitsFailed: result.progress.filter((p) => p.state === 'failed')
                .length,
            unitsSkippedByBudget: result.progress.filter(
                (p) => p.state === 'skipped_budget',
            ).length,
            languages: result.languages,
            // Known to the run that made the plan; its continuations keep it.
            mapFailedLanguages:
                result.mapFailedLanguages ??
                scan.coverage?.mapFailedLanguages ??
                [],
            filesBeyondPlan:
                result.filesBeyondPlan ?? scan.coverage?.filesBeyondPlan ?? 0,
            ...((result.unchangedFiles ?? scan.coverage?.unchangedFiles) !==
            undefined
                ? {
                      unchangedFiles:
                          result.unchangedFiles ??
                          scan.coverage?.unchangedFiles,
                  }
                : {}),
            ...((result.notAppCode ?? scan.coverage?.notAppCode)?.length
                ? {
                      notAppCode: (result.notAppCode ??
                          scan.coverage?.notAppCode)!.slice(0, 200),
                      notAppCodeTotal:
                          result.notAppCode?.length ??
                          scan.coverage?.notAppCodeTotal,
                  }
                : {}),
            // Made with the plan; its continuations keep it. What the scan
            // did so far is set against it, for the next scan's basis and
            // for the banner.
            ...(() => {
                const forecast = result.forecast ?? scan.coverage?.forecast;
                const lensTrace = mergeTrace(
                    scan.coverage?.lensTrace,
                    result.lensTrace,
                );
                return {
                    ...(forecast && {
                        forecast: {
                            ...forecast,
                            actual: {
                                // This scan's own: a carried-on plan arrives
                                // with lenses the earlier scan ran.
                                lensRuns: Math.max(
                                    0,
                                    lensRunsOf(
                                        result.units,
                                        result.progress,
                                        LENS_PASSES,
                                    ) - (forecast.inheritedLensRuns ?? 0),
                                ),
                                usd: meter.snapshot().usd,
                                ...(lensTrace?.investigations?.length
                                    ? { investigated: true as const }
                                    : {}),
                            },
                        },
                    }),
                    ...(lensTrace && { lensTrace }),
                };
            })(),
        };

        // What the independent check set aside, and why: shown to the team,
        // never read back to suppress a later finding.
        const refutedFindings = mergeRefuted(
            scan.refutedFindings,
            result.refuted ?? [],
        );
        const refutedWrite = refutedFindings.length ? { refutedFindings } : {};

        // The provider stopped answering (quota, key, or every call failing):
        // what was read is kept, nothing is resolved, and no continuation is
        // queued to fail the same way on the rest of the plan.
        if (result.stoppedByProvider && !result.stoppedByBudget) {
            await this.ownedUpdate(scan, jobId, {
                progress: result.progress,
                spend: meter.snapshot(),
                committedSpend: meter.committedSpend(),
                coverage,
                ...refutedWrite,
                outcome: counts,
            });
            throw new ScanFailure(
                scanProviderStoppedMessage(result.stoppedByProvider),
            );
        }

        if (!result.finished && !result.stoppedByBudget && !signal?.aborted) {
            // A slice that neither made the plan nor moved a unit would hand
            // the same work to the next one, and the next, forever.
            if (!planned && !movedAUnit(scan.progress ?? [], result.progress)) {
                throw new ScanFailure(SCAN_NO_PROGRESS_MESSAGE);
            }
            // The sandbox is about to expire: persist and let a new job, with
            // a new sandbox, take the rest. Queued again until a worker takes
            // it, so the wait is not read as a stopped worker.
            await this.ownedUpdate(scan, jobId, {
                status: SecurityScanStatus.QUEUED,
                progress: result.progress,
                spend: meter.snapshot(),
                // A request the slice gave up on (a timed-out plan) may
                // still be billed: its reservation passes to the next slice.
                committedSpend: meter.committedSpend(),
                coverage,
                ...refutedWrite,
                outcome: counts,
            });
            await this.enqueueContinuation(scan, orgTeam);
            return { continued: true, units: coverage };
        }

        if (signal?.aborted && !result.stoppedByBudget) {
            throw new Error('Security scan job was aborted');
        }

        // Not one area examined, and some failed (the provider down for every
        // lens): that is a failed scan, never a clean one.
        if (!coverage.unitsTotal && !result.stoppedByBudget) {
            throw new ScanFailure(
                'No source files could be planned for examination. This scan provides no security coverage.',
            );
        }
        // Resolution goes by class and file: a failed unit whose other lenses
        // read to the end examined those classes, and they resolve.
        if (
            !coverage.examinedByClass.some((e) => e.filePaths.length) &&
            coverage.unitsFailed
        ) {
            throw new ScanFailure(SCAN_NO_AREA_EXAMINED_MESSAGE);
        }
        // Most of the plan read nothing (697 of 711 areas, in production):
        // that is no complete scan, and its few reads resolve nothing. A unit
        // that failed in some lenses but read others did read its area.
        const readSomething = result.progress.filter(
            (p) =>
                p.state === 'done' ||
                (p.state === 'failed' && !!p.examinedByClass?.length),
        ).length;
        const readNothing = result.progress.filter(
            (p) => p.state === 'failed' && !p.examinedByClass?.length,
        ).length;
        if (!result.stoppedByBudget && readNothing > readSomething) {
            await this.ownedUpdate(scan, jobId, {
                progress: result.progress,
                spend: meter.snapshot(),
                committedSpend: meter.committedSpend(),
                coverage,
                ...refutedWrite,
                outcome: counts,
            });
            throw new ScanFailure(SCAN_MOSTLY_FAILED_MESSAGE);
        }

        // A job aborted (timed out) resolves nothing: another may run next.
        signal?.throwIfAborted();
        // Nor does a scan cancelled, or taken by another job, after its last
        // unit: resolving would close issues for a scan that did not finish.
        await stillOwned();

        // What this scan carries from an earlier one's plan, in an area it
        // did not read again, it holds as found: seen by it, not resolved
        // below. Where it did read the area again, the unit decided: found
        // again (sighted above) or gone.
        const readAgain = new Set(
            coverage.examinedByClass.flatMap((e) =>
                e.filePaths.map(
                    (f) =>
                        `${e.vulnerabilityClass}\u0000${normalizeScanPath(f)}`,
                ),
            ),
        );
        const held = await this.issuesService.markScanFindingsSeen({
            organizationId: scan.organizationId,
            repositoryPlatform: scan.repository.platform as PlatformType,
            repositoryHost: scan.repository.host ?? '',
            repositoryId: scan.repository.id,
            fingerprints: (scan.reported ?? [])
                .filter(
                    (r) =>
                        !readAgain.has(
                            `${r.vulnerabilityClass}\u0000${normalizeScanPath(r.filePath)}`,
                        ),
                )
                .map((r) => r.fingerprint)
                .filter((fp): fp is string => !!fp),
            scanId: scan.uuid,
        });
        counts.stillOpen += held.sighted;

        // An open finding proven at an earlier commit and not stored again
        // by this scan (its file not read again, or read without it being
        // checked again): what this checkout holds of its files is recorded,
        // so a changed one shows the proof as from an older version.
        if (commitSha) await this.recordSeenAt(scan, sandbox, commitSha);

        // Only now is it known which files this scan examined end to end; an
        // open finding there that no unit reported again is gone.
        counts.resolved += await this.issuesService.resolveUnseenScanFindings({
            organizationId: scan.organizationId,
            repositoryPlatform: scan.repository.platform as PlatformType,
            repositoryHost: scan.repository.host ?? '',
            repositoryId: scan.repository.id,
            scanId: scan.uuid,
            // A carried-on plan did not read its inherited areas again:
            // they cannot supply a second independent miss.
            examined: coverage.examinedByClass,
            trackedFiles: result.trackedFiles,
            scanStartedAt: scan.startedAt ?? new Date().toISOString(),
        });

        // Issues earlier scans opened for one root cause fold into one, now
        // that this scan's sightings and resolutions are on record.
        // The whole limit, from what the lenses committed: the reserve.
        const foldingMeter = new ScanBudgetMeter(
            scan.budget,
            rates,
            meter.committedSpend(),
            model.contextWindowTokens,
        );
        foldingMeter.beforeEachRequest((committed) =>
            this.scans.raiseCommittedSpend(
                scan.uuid,
                committed,
                jobId,
                foldingMeter.snapshot(),
            ),
        );
        onMeter(foldingMeter);
        counts.consolidated =
            (counts.consolidated ?? 0) +
            (await this.consolidateIssues(scan, model, foldingMeter, signal));

        await this.kodyIssuesManagement
            .clearIssuesCache(scan.organizationId)
            .catch(() => undefined);

        // Attacks that combine what the scan saw: proposed, then each one
        // tested in the code by an independent agent. A bonus: a failure
        // or the limit leaves the findings as they are.
        const chainBase =
            storedReport ?? scan.applicationReport ?? applicationReport;
        const chainFindings = [...(scan.reported ?? []), ...jobReported];
        const attackChains =
            result.stoppedByBudget || !chainBase || !model.slot
                ? undefined
                : await this.attackChains(
                      engine,
                      scan,
                      chainBase,
                      chainFindings,
                      {
                          sandbox,
                          model,
                          meter: foldingMeter,
                          signal,
                          recorder,
                      },
                  ).catch(() => {
                      signal?.throwIfAborted();
                      return undefined;
                  });
        // Not looked at is not "none found": told, when there was something
        // to combine.
        const chainsSkipped =
            !attackChains &&
            !!chainBase &&
            chainEvidence(chainBase, chainFindings, scan.repository.id).length >
                1
                ? result.stoppedByBudget
                    ? ('budget' as const)
                    : ('failed' as const)
                : undefined;
        const instructionReview = result.stoppedByBudget
            ? undefined
            : await reviewInstructions({
                  scan,
                  slot: model.slot,
                  meter: foldingMeter,
                  report: applicationReport ?? scan.applicationReport,
                  findings: sampledFindings,
                  contracts: contractReport ?? scan.contractReport,
                  signal,
              });
        await this.ownedUpdate(scan, jobId, {
            ...(instructionReview && { instructionReview }),
            ...(chainBase &&
                attackChains &&
                (attackChains.kept.length > 0 ||
                    attackChains.unchecked.length > 0) && {
                    applicationReport: {
                        ...chainBase,
                        attackChains: attackChains.kept,
                        ...(attackChains.unchecked.length && {
                            uncheckedChains: attackChains.unchecked,
                        }),
                    },
                }),
            ...(chainBase &&
                chainsSkipped && {
                    applicationReport: { ...chainBase, chainsSkipped },
                }),
            status: result.stoppedByBudget
                ? SecurityScanStatus.STOPPED_BY_BUDGET
                : SecurityScanStatus.COMPLETED,
            progress: result.progress,
            spend: foldingMeter.committedSpend(),
            coverage,
            ...refutedWrite,
            outcome: counts,
            finishedAt: new Date().toISOString(),
        });
        // The packages were listed before the code, so a scan that stopped at
        // its spending limit has the whole list too.
        await this.queueAdvisoryCheck(scan);

        return {
            status: 'finished',
            outcome: counts,
            spend: foldingMeter.committedSpend(),
        };
    }

    /**
     * Folds the repository's open issues that share a root cause: each issue
     * not compared since it last changed is compared with the rest, on the
     * scan's model and within its spend cap, for at most
     * CONSOLIDATION_WINDOW_MS. What is left is compared by a later scan.
     * Returns how many issues were folded into another.
     */
    private async consolidateIssues(
        scan: SecurityScanRecord,
        model: SecurityScanModel,
        meter: ScanBudgetMeter,
        signal: AbortSignal | undefined,
    ): Promise<number> {
        const scope = {
            organizationId: scan.organizationId,
            repositoryPlatform: scan.repository.platform as PlatformType,
            repositoryHost: scan.repository.host ?? '',
            repositoryId: scan.repository.id,
        };
        if (meter.isExhausted() || !model.slot) {
            return 0;
        }
        try {
            const open = (
                await this.issuesService.findOpenScanFindings(scope)
            ).map((f) => ({
                ...f,
                vulnerabilityClass: f.vulnerabilityClass as VulnClass,
                severity: f.severity as ScanFinding['severity'],
            }));
            const subjects = new Set(
                open
                    .filter(
                        (f) =>
                            !f.consolidatedAt ||
                            (!!f.lastSeenAt && f.consolidatedAt < f.lastSeenAt),
                    )
                    .map((f) => f.fingerprint),
            );
            if (!subjects.size || open.length < 2) {
                return 0;
            }
            const stopAt = Date.now() + CONSOLIDATION_WINDOW_MS;
            const call = rootCauseCallOn(
                LLM.run.bind(LLM),
                model.slot,
                scan.organizationId,
            );
            const { absorbed, compared } = await runWithUsageMeter(
                meter,
                () =>
                    consolidateOpenIssues(call, open, subjects, {
                        isFinal: () => meter.isExhausted() || !!signal?.aborted,
                        shouldStop: () =>
                            Date.now() >= stopAt ||
                            meter.isExhausted() ||
                            !!signal?.aborted,
                    }),
                {
                    organizationId: scan.organizationId,
                    teamId: scan.teamId,
                    repositoryId: scan.repository.id,
                },
            );
            let folded = 0;
            // A fold that did not land (an issue changed since it was read)
            // leaves its duplicate to be compared again next time.
            const unfolded = new Set<string>();
            for (const { issue, into } of absorbed) {
                if (
                    await this.issuesService.foldScanIssueInto({
                        ...scope,
                        fingerprint: issue.fingerprint,
                        into: into.fingerprint,
                    })
                ) {
                    folded++;
                } else if (issue.fingerprint) {
                    unfolded.add(issue.fingerprint);
                }
            }
            await this.issuesService.markScanIssuesConsolidated({
                ...scope,
                fingerprints: compared.filter((fp) => !unfolded.has(fp)),
                at: new Date().toISOString(),
            });
            return folded;
        } catch (error) {
            // Folding duplicates is housekeeping: the scan's own result stands.
            logger.warn({
                message: `Security scan ${scan.uuid} could not fold duplicate issues`,
                context: SecurityScanJobProcessor.name,
                error,
                metadata: {
                    scanId: scan.uuid,
                    organizationId: scan.organizationId,
                    repositoryId: scan.repository.id,
                },
            });
            return 0;
        }
    }

    /**
     * Records, on each open finding proven at another commit, the blobs this
     * checkout holds for the files it was proven on. Fail-open: without it a
     * finding reads as it did, never as more sure.
     */
    private async recordSeenAt(
        scan: SecurityScanRecord,
        sandbox: SandboxInstance,
        commitSha: string,
    ): Promise<void> {
        const scope = {
            organizationId: scan.organizationId,
            repositoryPlatform: scan.repository.platform as PlatformType,
            repositoryHost: scan.repository.host ?? '',
            repositoryId: scan.repository.id,
        };
        try {
            const proofs = await this.issuesService.findScanFindingProofsBefore(
                { ...scope, commitSha },
            );
            if (!proofs.length) return;
            const listing = await sandbox.run(
                `git -C ${sandbox.repoDir} ls-files -s -z`,
                { timeoutMs: 60_000 },
            );
            if (listing?.exitCode !== 0 || !listing.stdout) return;
            const blobs = parseStagedListing(listing.stdout);
            const seenAt: Record<string, CodeStamp> = {};
            for (const proof of proofs) {
                const stamp = stampOf(
                    commitSha,
                    blobs,
                    proof.provenAt.files.map((f) => f.path),
                );
                if (stamp) seenAt[proof.fingerprint] = stamp;
            }
            await this.issuesService.recordScanFindingsSeenAt({
                ...scope,
                commitSha,
                seenAt,
            });
        } catch (error) {
            logger.warn({
                message:
                    'Could not record which version of the code earlier proofs were made on',
                context: SecurityScanJobProcessor.name,
                error,
                metadata: {
                    organizationId: scan.organizationId,
                    scanId: scan.uuid,
                },
            });
        }
    }

    private async storeFinding(
        scan: SecurityScanRecord,
        finding: ScanFinding,
        commitSha: string | undefined,
        owners: ScanOwnerResolver,
    ) {
        if (finding.occurrenceOf) {
            // One more place of an issue's root cause: recorded on that issue.
            const folded = await this.issuesService.addScanFindingOccurrence({
                organizationId: scan.organizationId,
                repositoryPlatform: scan.repository.platform as PlatformType,
                repositoryHost: scan.repository.host ?? '',
                repositoryId: scan.repository.id,
                holderFingerprint: finding.occurrenceOf,
                occurrence: occurrenceOf(
                    finding,
                    ownFingerprintOf(scan, finding),
                ),
                scanId: scan.uuid,
            });
            if (folded) {
                return folded.outcome;
            }
            // The issue it belongs to is gone: the place is an issue of its own.
            finding.occurrenceOf = undefined;
        }
        try {
            const owner = await owners.ownerOf(finding.filePath);
            const { outcome, issue, dismissalLapsed } =
                await this.issuesService.upsertScanFinding({
                    // A credential the lens quoted is named by its kind only.
                    title: maskCredentials(finding.title),
                    description: maskCredentials(
                        buildIssueDescription(finding, commitSha),
                    ),
                    filePath: finding.filePath,
                    language: finding.language,
                    label: LabelType.SECURITY,
                    severity: finding.severity as SeverityLevel,
                    repository: {
                        id: scan.repository.id,
                        name: scan.repository.name,
                        full_name: scan.repository.fullName,
                        platform: scan.repository.platform as PlatformType,
                        host: scan.repository.host ?? '',
                    },
                    organizationId: scan.organizationId,
                    owner,
                    reporter: { gitId: 'kodus', username: 'Kodus' },
                    fingerprint: fingerprintOf(scan, finding),
                    cwe: finding.cwe,
                    vulnerabilityClass: finding.vulnerabilityClass,
                    symbol: finding.symbol,
                    startLine: finding.startLine,
                    endLine: finding.endLine,
                    evidence: {
                        attackPath: finding.attackPath.map((step) => ({
                            ...step,
                            note: maskCredentials(step.note),
                        })),
                        ...(finding.reproduction
                            ? {
                                  // The model wrote the test beside the code
                                  // it read: a key there can be copied here.
                                  reproduction: {
                                      ...finding.reproduction,
                                      content: maskCredentials(
                                          finding.reproduction.content,
                                      ),
                                      command: maskCredentials(
                                          finding.reproduction.command,
                                      ),
                                  },
                              }
                            : {}),
                        ...(finding.assumption
                            ? {
                                  assumption: maskCredentials(
                                      finding.assumption,
                                  ),
                              }
                            : {}),
                        ...(finding.foothold
                            ? { foothold: maskCredentials(finding.foothold) }
                            : {}),
                        ...(finding.summary
                            ? { summary: finding.summary }
                            : {}),
                        ...(finding.verified !== undefined
                            ? { verified: finding.verified }
                            : {}),
                        ...(finding.readerCheck
                            ? { readerCheck: finding.readerCheck }
                            : {}),
                        ...(finding.provenAt
                            ? { provenAt: finding.provenAt }
                            : {}),
                    },
                    lastSeenScanId: scan.uuid,
                    ...(commitSha ? { lastSeenCommitSha: commitSha } : {}),
                });
            // The review date of a dismissal passed: the issue is open again,
            // and the log says so once. The issue is the record that matters.
            if (dismissalLapsed && this.decisions)
                await this.decisions
                    .insert({
                        organizationId: scan.organizationId,
                        repository: {
                            platform: scan.repository.platform,
                            host: scan.repository.host ?? '',
                            id: scan.repository.id,
                        },
                        subject: { kind: 'issue', key: issue.uuid },
                        action: 'expired',
                        previousUntil: new Date(dismissalLapsed.until),
                        by: 'system',
                    })
                    .catch(() => undefined);
            return outcome;
        } catch (error) {
            // Not swallowed: the unit is not recorded as done, the scan fails
            // before resolving anything, and running it again retries it.
            logger.error({
                message: 'Could not store a security-scan finding',
                context: SecurityScanJobProcessor.name,
                error,
                metadata: {
                    organizationId: scan.organizationId,
                    teamId: scan.teamId,
                    scanId: scan.uuid,
                    filePath: finding.filePath,
                },
            });
            throw error;
        }
    }

    private async enqueueContinuation(
        scan: SecurityScanRecord,
        orgTeam: OrganizationAndTeamData,
    ): Promise<void> {
        await this.jobQueue.enqueue({
            correlationId: scan.uuid,
            workflowType: WorkflowType.SECURITY_SCAN,
            handlerType: HandlerType.SIMPLE_FUNCTION,
            payload: { scanId: scan.uuid, organizationAndTeamData: orgTeam },
            organizationAndTeamData: orgTeam,
            status: JobStatus.PENDING,
            priority: 0,
            retryCount: 0,
            maxRetries: 2,
        });
    }

    async handleFailure(jobId: string, error: Error): Promise<void> {
        await this.markFailed(jobId, error);
    }

    private async markFailed(jobId: string, error: Error): Promise<void> {
        await this.jobRepository.update(jobId, {
            status: JobStatus.FAILED,
            errorClassification: ErrorClassification.PERMANENT,
            lastError: String(error?.message ?? error).slice(0, 1000),
            failedAt: new Date(),
        } as any);
    }

    async markCompleted(jobId: string, result?: unknown): Promise<void> {
        await this.jobRepository.update(jobId, {
            status: JobStatus.COMPLETED,
            completedAt: new Date(),
            currentStage: 'DONE',
            result,
        } as any);
    }
}

/** How long the end of a scan may spend folding duplicate issues. */
const CONSOLIDATION_WINDOW_MS = 6 * 60 * 1000;

/**
 * The limit the lenses run within: the scan's, less what folding duplicate
 * issues at the end may spend (5% of it, at least $0.05 and at most $0.50,
 * or the same share of a token limit, never more than half of a small one).
 * No limit, no reserve.
 */
export function withFoldingReserve(
    budget: SecurityScanRecord['budget'],
): SecurityScanRecord['budget'] {
    const share = (total: number, floor: number, ceiling: number) =>
        total - Math.min(ceiling, Math.max(floor, total * 0.05), total / 2);
    return {
        ...(budget.maxUsd !== undefined
            ? { maxUsd: share(budget.maxUsd, 0.05, 0.5) }
            : {}),
        ...(budget.maxTokens !== undefined
            ? {
                  maxTokens: Math.floor(
                      share(budget.maxTokens, 50_000, 1_000_000),
                  ),
              }
            : {}),
    };
}

/**
 * The issue body: what the auditor wrote and how to fix it. The attack path
 * and the reproduction test travel as structured evidence on the issue, which
 * the issue page shows in sections of their own.
 */
export function buildIssueDescription(
    finding: ScanFinding,
    commitSha?: string,
): string {
    const parts = [finding.description];
    if (finding.suggestedFix) {
        parts.push(`**Fix**\n${finding.suggestedFix}`);
    }
    if (finding.cwe || commitSha) {
        parts.push(
            [finding.cwe, commitSha ? `found at ${commitSha.slice(0, 12)}` : '']
                .filter(Boolean)
                .join(' · '),
        );
    }
    return parts.join('\n\n');
}

/**
 * Whether a unit's state, or the lenses it ran, changed in this slice. A
 * unit the slice never reached comes back pending with no lens run, whether
 * or not it had an entry: that is no move.
 */
function movedAUnit(
    before: ScanUnitProgress[],
    after: ScanUnitProgress[],
): boolean {
    const keyOf = (p: ScanUnitProgress) =>
        `${p.state}:${(p.lensesRun ?? []).join(',')}`;
    const untouched = 'pending:';
    const was = new Map(before.map((p) => [p.unitId, keyOf(p)]));
    return after.some((p) => keyOf(p) !== (was.get(p.unitId) ?? untouched));
}

/**
 * Where a slice's meter starts: what was spent, or what the slice before
 * may have been billed when it ended with requests in flight (its committed
 * spend is still set), whichever is more.
 */
function carriedSpend(scan: SecurityScanRecord): SecurityScanSpend {
    const spent = scan.spend;
    const committed = scan.committedSpend;
    if (!committed) {
        return spent;
    }
    const most = (a?: number, b?: number) => Math.max(a ?? 0, b ?? 0);
    return {
        usd: most(spent?.usd, committed.usd),
        inputTokens: most(spent?.inputTokens, committed.inputTokens),
        outputTokens: most(spent?.outputTokens, committed.outputTokens),
        requests: most(spent?.requests, committed.requests),
    };
}

function toReported(
    finding: ScanFinding,
    fingerprint: string,
): ScanReportedFinding {
    return {
        fingerprint,
        vulnerabilityClass: finding.vulnerabilityClass,
        cwe: finding.cwe,
        title: maskCredentials(finding.title),
        description: maskCredentials(finding.description),
        severity: finding.severity,
        filePath: finding.filePath,
        startLine: finding.startLine,
        endLine: finding.endLine,
        attackPath: finding.attackPath.map((step) => ({
            ...step,
            note: maskCredentials(step.note),
        })),
        ...(finding.verified !== undefined
            ? { verified: finding.verified }
            : {}),
        ...(finding.assumption
            ? { assumption: maskCredentials(finding.assumption) }
            : {}),
        ...(finding.foothold
            ? { foothold: maskCredentials(finding.foothold) }
            : {}),
    };
}

export { ScanFailure };

/**
 * What a failed scan shows. Its error is returned by the API to everyone who
 * can see the repository, so the raw message (clone URLs, database errors,
 * internal paths) stays in the log; only a sentence written for the user, or
 * the model provider's own answer, redacted, is kept on the scan.
 */
export function scanErrorMessage(error: unknown): string {
    if (error instanceof ScanFailure) {
        return error.message;
    }
    const provider = extractProviderMessage(error);
    if (provider) {
        return `The model provider refused a request: ${provider}`;
    }
    return 'The scan stopped on an internal error. Its findings so far are kept; run it again, and contact support if it keeps failing.';
}

/** What earlier slices examined, with what this one did. */
function mergeExamined(
    earlier: ScanExaminedClass[],
    now: ScanExaminedClass[],
): ScanExaminedClass[] {
    const byClass = new Map<VulnClass, Set<string>>();
    for (const { vulnerabilityClass, filePaths } of [...earlier, ...now]) {
        const files = byClass.get(vulnerabilityClass) ?? new Set<string>();
        filePaths.forEach((f) => files.add(f));
        byClass.set(vulnerabilityClass, files);
    }
    return [...byClass].map(([vulnerabilityClass, files]) => ({
        vulnerabilityClass,
        filePaths: [...files],
    }));
}
