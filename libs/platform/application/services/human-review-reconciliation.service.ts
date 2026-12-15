import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { ImplementationStatus } from '@libs/platformData/domain/pullRequests/enums/implementationStatus.enum';
import { isHumanReviewLabelName } from '@libs/code-review/domain/approval/human-review-label-name';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { OrganizationDeletionGuard } from '@libs/core/infrastructure/organization-deletion/organization-deletion.guard';
import { hasCompletePrFileList } from '@libs/code-review/domain/review-files';
import { approvalPrMetadataKey } from '@libs/code-review/domain/approval/approval-pr-metadata';
import { hasOpenFinding } from '@libs/code-review/domain/approval/own-change-request';
import { GithubChecksService } from '../../infrastructure/adapters/services/github/github-checks.service';
import {
    CheckConclusion,
    CheckStatus,
} from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';
import { DataSource } from 'typeorm';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import {
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
    IAutomationExecutionService,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import {
    CODE_BASE_CONFIG_SERVICE_TOKEN,
    ICodeBaseConfigService,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { createLogger } from '@libs/core/log/logger';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { CodeManagementService } from '../../infrastructure/adapters/services/codeManagement.service';

export interface HumanReviewTarget {
    platform?: PlatformType;
    organizationAndTeamData: OrganizationAndTeamData;
    teamAutomationId: string;
    repository: { id: string; name: string; fullName?: string };
    prNumber: number;
    providerHost: string;
}

export function reviewProviderHost(
    pullRequestUrl?: string,
    platform = PlatformType.GITHUB,
) {
    if (!pullRequestUrl || !URL.canParse(pullRequestUrl)) return undefined;
    const url = new URL(pullRequestUrl);
    if (
        !['https:', 'http:'].includes(url.protocol) ||
        url.username ||
        url.password
    )
        return undefined;
    return platform === PlatformType.GITHUB && url.host === 'api.github.com'
        ? 'github.com'
        : url.host;
}

const table = 'kodus_workflow.human_review_labels';
const targetKey = (t: HumanReviewTarget) =>
    JSON.stringify([
        t.organizationAndTeamData.organizationId,
        t.organizationAndTeamData.teamId,
        t.platform ?? PlatformType.GITHUB,
        t.providerHost,
        t.repository.id,
        t.prNumber,
    ]);

type ReconciliationCause =
    | 'settings_unavailable'
    | 'paths_unavailable'
    | 'snapshot_unavailable'
    | 'findings_unavailable'
    | 'threads_unavailable';
class ReconciliationError extends Error {
    constructor(readonly causeCode: ReconciliationCause) {
        super(causeCode);
    }
}
function diagnostic(error: unknown, key: string, target?: HumanReviewTarget) {
    const status = Number((error as { status?: number })?.status);
    return {
        key,
        organizationId: target?.organizationAndTeamData.organizationId,
        teamId: target?.organizationAndTeamData.teamId,
        repositoryId: target?.repository.id,
        prNumber: target?.prNumber,
        causeCode:
            error instanceof ReconciliationError
                ? error.causeCode
                : Number.isInteger(status) && status >= 400 && status < 600
                  ? 'provider_http_error'
                  : 'dependency_error',
        httpStatus:
            Number.isInteger(status) && status >= 400 && status < 600
                ? status
                : undefined,
    };
}
@Injectable()
export class HumanReviewReconciliationService {
    private readonly logger = createLogger(
        HumanReviewReconciliationService.name,
    );

    /** Skips organizations being deleted. */
    @Optional()
    @Inject(OrganizationDeletionGuard)
    private readonly deletionGuard?: OrganizationDeletionGuard;

    constructor(
        private readonly db: DataSource,
        private readonly git: CodeManagementService,
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly executions: IAutomationExecutionService,
        @Inject(CODE_BASE_CONFIG_SERVICE_TOKEN)
        private readonly configs: ICodeBaseConfigService,
        private readonly checks?: GithubChecksService,
        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequests?: IPullRequestsService,
    ) {}

    async refresh(
        target: HumanReviewTarget,
        track: boolean,
        verifyLifecycle = false,
    ) {
        const key = targetKey(target);
        try {
            const rows = track
                ? await this.db.query(
                      `INSERT INTO ${table}(key,target,verify_lifecycle) VALUES ($1,$2,$3)
                        ON CONFLICT (key) DO UPDATE SET verify_lifecycle=${table}.verify_lifecycle OR excluded.verify_lifecycle,pending_checks=0,target=excluded.target, revision=gen_random_uuid(), failures=0, next_check=now()
                        RETURNING key`,
                      [key, target, verifyLifecycle],
                  )
                : await this.db.query(
                      `UPDATE ${table} SET verify_lifecycle=verify_lifecycle OR $2,pending_checks=0,revision=gen_random_uuid(), failures=0, next_check=now() WHERE key=$1 RETURNING key`,
                      [key, verifyLifecycle],
                  );
            if (rows.length) await this.reconcile(key, target);
        } catch (error) {
            this.logger.error({
                metadata: {
                    ...diagnostic(error, key, target),
                    operation: 'schedule',
                },
                message: 'Could not schedule human review label reconciliation',
                context: HumanReviewReconciliationService.name,
            });
        }
    }

    async retryDue() {
        const rows: { key: string; target: HumanReviewTarget }[] =
            await this.db.query(
                `SELECT key,target FROM ${table} WHERE next_check <= now() ORDER BY next_check LIMIT 100`,
            );
        for (const row of rows) {
            if (
                await this.deletionGuard?.isDeleting(
                    row.target.organizationAndTeamData?.organizationId,
                )
            )
                continue;
            await this.reconcile(row.key, row.target);
        }
    }

    private async labelName(
        target: HumanReviewTarget,
        headSha: string,
        baseSha: string,
        config: Awaited<
            ReturnType<ICodeBaseConfigService['getApprovalLabelConfig']>
        >,
        changedFilesCount?: number,
    ) {
        if (config.reviewSettingsError)
            throw new ReconciliationError('settings_unavailable');
        if (config.approvalSettingsMayVaryByDirectory) {
            const files = await this.git.getFilesByPullRequestId(
                { ...target, headSha, baseSha },
                PlatformType.GITHUB,
            );
            if (
                changedFilesCount === undefined ||
                !hasCompletePrFileList(files, changedFilesCount)
            )
                throw new ReconciliationError('paths_unavailable');
            config = await this.configs.getApprovalLabelConfig(
                target.organizationAndTeamData,
                target.repository,
                files.flatMap((file) => [
                    file,
                    ...(file.previous_filename
                        ? [{ filename: file.previous_filename }]
                        : []),
                ]),
            );
        }
        if (config.reviewSettingsError)
            throw new ReconciliationError('settings_unavailable');
        if (config.humanReviewLabelEnabled !== true) return;
        const name =
            config.humanReviewLabelName ?? 'kody-ready-for-human-review';
        const approvalInputs = [
            ...(config.approvalLabels ?? []),
            ...(config.approvalPolicies ?? []).flatMap((p) => p.labels ?? []),
        ];
        if (!isHumanReviewLabelName(name)) return;
        if (
            approvalInputs.some(
                (label) => label.toLowerCase() === name.toLowerCase(),
            )
        )
            return;
        return name;
    }

    private latestExecution(t: HumanReviewTarget) {
        return this.executions.findLatestExecutionByFilters(
            {
                teamAutomation: { uuid: t.teamAutomationId },
                repositoryId: t.repository.id,
                pullRequestNumber: t.prNumber,
            },
            {
                rethrow: true,
                ignoreVerifiedNoChange: true,
                repositoryInstance: {
                    platform: t.platform ?? PlatformType.GITHUB,
                    host: t.providerHost,
                },
            },
        );
    }

    private async hasUnresolvedFindings(
        t: HumanReviewTarget,
        platform: PlatformType,
        commentIds: string[],
    ) {
        const stored = await this.pullRequests?.findByNumberAndRepositoryId(
            t.prNumber,
            t.repository.id,
            t.organizationAndTeamData,
            {
                'files.suggestions.comment': 1,
                'files.suggestions.implementationStatus': 1,
            },
        );
        if (!stored) throw new ReconciliationError('findings_unavailable');
        const implemented = new Set(
            stored.files.flatMap((file) =>
                (file.suggestions ?? [])
                    .filter(
                        (suggestion) =>
                            suggestion.implementationStatus ===
                                ImplementationStatus.IMPLEMENTED &&
                            suggestion.comment?.id,
                    )
                    .map((suggestion) => String(suggestion.comment.id)),
            ),
        );
        const remaining = commentIds.filter(
            (id: string) => !implemented.has(id),
        );
        const comments = !remaining.length
            ? []
            : platform === PlatformType.GITHUB
              ? await this.git.getPullRequestReviewThreads(t, platform)
              : await this.git.getPullRequestReviewComments(t, platform);
        if (!Array.isArray(comments))
            throw new ReconciliationError('threads_unavailable');
        return (
            remaining.length > 0 &&
            hasOpenFinding(remaining, comments, platform)
        );
    }

    private async reconcile(key: string, target: HumanReviewTarget) {
        let revision: string | undefined;
        let operation = 'read_tracking';
        try {
            for (let pass = 0; pass < 6; pass++) {
                const [row]: {
                    target: HumanReviewTarget;
                    managed: string | null;
                    managed_head: string | null;
                    verify_lifecycle: boolean;
                    revision: string;
                    dismissed: { execution: string; name: string } | null;
                }[] = await this.db.query(
                    `SELECT target,managed,managed_head,verify_lifecycle,revision,dismissed FROM ${table} WHERE key=$1`,
                    [key],
                );
                if (!row) return;
                revision = row.revision;
                const t = row.target;
                target = t;
                operation = 'read_execution';
                const platform = t.platform ?? PlatformType.GITHUB;
                const github = platform === PlatformType.GITHUB;
                const latest = await this.latestExecution(t);
                const trusted =
                    (latest?.status === AutomationStatus.SUCCESS ||
                        // A rebase that changed nothing since a clean review (#2896).
                        (latest?.status === AutomationStatus.SKIPPED &&
                            !!latest.dataExecution?.humanReview)) &&
                    latest.dataExecution?.platformType === platform &&
                    latest.dataExecution?.providerHost === t.providerHost;
                const ready = trusted && latest.dataExecution.humanReview;
                const pending =
                    trusted && latest.dataExecution.pendingHumanReview;
                if (!github && !pending) {
                    await this.db.query(
                        // A verified no-change skip can reveal the previous pending review again.
                        latest?.status === AutomationStatus.IN_PROGRESS
                            ? `UPDATE ${table} SET next_check=now()+interval '5 minutes' WHERE key=$1 AND revision=$2`
                            : `DELETE FROM ${table} WHERE key=$1 AND revision=$2`,
                        [key, row.revision],
                    );
                    return;
                }
                const readSnapshot = async () => {
                    operation = 'read_snapshot';
                    const live = await this.git.getPullRequest(
                        { ...t, includeLabels: true },
                        platform,
                    );
                    if (
                        !live?.head?.sha ||
                        (github && !Array.isArray(live.labels)) ||
                        reviewProviderHost(live.prURL, platform) !==
                            t.providerHost
                    )
                        throw new ReconciliationError('snapshot_unavailable');
                    return live;
                };
                const lifecycle = row.verify_lifecycle
                    ? await readSnapshot()
                    : undefined;
                if (lifecycle && lifecycle.state !== 'open' && !row.managed) {
                    await this.db.query(
                        `DELETE FROM ${table} WHERE key=$1 AND revision=$2`,
                        [key, row.revision],
                    );
                    return;
                }
                operation = 'read_settings';
                const config =
                    ready &&
                    github &&
                    (!lifecycle || lifecycle.state === 'open')
                        ? await this.configs.getApprovalLabelConfig(
                              t.organizationAndTeamData,
                              t.repository,
                              [],
                          )
                        : undefined;
                if (config?.reviewSettingsError)
                    throw new ReconciliationError('settings_unavailable');
                if (
                    ready &&
                    (!lifecycle || lifecycle.state === 'open') &&
                    !row.managed &&
                    !pending &&
                    config.humanReviewLabelEnabled !== true &&
                    !config.approvalSettingsMayVaryByDirectory
                ) {
                    await this.db.query(
                        `UPDATE ${table} SET failures=0,verify_lifecycle=false,next_check=now()+interval '5 minutes' WHERE key=$1 AND revision=$2`,
                        [key, row.revision],
                    );
                    return;
                }
                const live = lifecycle ?? (await readSnapshot());
                if (
                    latest?.status === AutomationStatus.IN_PROGRESS &&
                    live.state === 'open' &&
                    row.managed_head === live.head.sha
                ) {
                    await this.db.query(
                        `UPDATE ${table} SET verify_lifecycle=false,next_check=now()+interval '5 minutes' WHERE key=$1 AND revision=$2`,
                        [key, row.revision],
                    );
                    return;
                }
                if (
                    pending &&
                    !row.managed &&
                    !ready &&
                    live.state === 'open' &&
                    pending.headSha === live.head.sha &&
                    pending.baseSha === live.base?.sha &&
                    approvalPrMetadataKey(live) === pending.metadataKey
                ) {
                    operation = 'verify_findings';
                    if (
                        await this.hasUnresolvedFindings(
                            t,
                            platform,
                            pending.commentIds,
                        )
                    ) {
                        await this.db.query(
                            `UPDATE ${table} SET failures=0,pending_checks=least(pending_checks+1,8),next_check=now()+make_interval(mins=>least(180,1 << least(pending_checks,8))) WHERE key=$1 AND revision=$2`,
                            [key, row.revision],
                        );
                        return;
                    }
                    const disposition = {
                        headSha: pending.headSha,
                        baseSha: pending.baseSha,
                        reason: pending.reason,
                    };
                    const current = await this.git.getPullRequest(
                        { ...t, includeLabels: true },
                        platform,
                    );
                    if (
                        current?.state !== 'open' ||
                        current.head?.sha !== pending.headSha ||
                        current.base?.sha !== pending.baseSha ||
                        reviewProviderHost(current.prURL, platform) !==
                            t.providerHost ||
                        (github && !Array.isArray(current.labels)) ||
                        approvalPrMetadataKey(current) !== pending.metadataKey
                    )
                        continue;
                    if ((await this.latestExecution(t))?.uuid !== latest.uuid)
                        continue;
                    const promoted = await this.db.transaction(async (tx) => {
                        const locked = await tx.query(
                            `SELECT key FROM ${table} WHERE key=$1 AND revision=$2 FOR UPDATE`,
                            [key, row.revision],
                        );
                        if (!locked.length) return false;
                        const [updated] = await tx.query(
                            `UPDATE automation_execution SET "dataExecution"=("dataExecution" - 'pendingHumanReview') || jsonb_build_object('humanReview',$2::jsonb) WHERE uuid=$1 AND status='success' AND "dataExecution"->'pendingHumanReview'=$3::jsonb RETURNING uuid`,
                            [
                                latest.uuid,
                                JSON.stringify(disposition),
                                JSON.stringify(pending),
                            ],
                        );
                        if (!updated.length) return false;
                        await tx.query(
                            `UPDATE code_review_execution SET message=$2 WHERE automation_execution_id=$1 AND stage_name='Kody Review Finished'`,
                            [
                                latest.uuid,
                                'Kody review passed · Human approval required. ' +
                                    pending.reason,
                            ],
                        );
                        await tx.query(
                            `UPDATE ${table} SET revision=gen_random_uuid(),next_check=now() WHERE key=$1`,
                            [key],
                        );
                        return true;
                    });
                    if (promoted && github && this.checks) {
                        const owner = t.repository.fullName?.split('/')[0];
                        if (owner) {
                            const checkTarget = {
                                organizationAndTeamData:
                                    t.organizationAndTeamData,
                                repository: { owner, name: t.repository.name },
                            };
                            const id = await this.checks.findCheckRun({
                                ...checkTarget,
                                headSha: pending.headSha,
                                name: 'Kody Code Review',
                            });
                            if (id)
                                await this.checks.updateCheckRun({
                                    ...checkTarget,
                                    checkRunId: id,
                                    status: CheckStatus.COMPLETED,
                                    conclusion: CheckConclusion.SUCCESS,
                                    output: {
                                        title: 'Kody review passed · Human approval required',
                                        summary: pending.reason,
                                    },
                                });
                        }
                    }
                    continue;
                }
                const current =
                    ready &&
                    live.state === 'open' &&
                    ready.headSha === live.head.sha &&
                    ready.baseSha === live.base?.sha;
                const name = current
                    ? await this.labelName(
                          t,
                          ready.headSha,
                          ready.baseSha,
                          config,
                          live.changedFilesCount,
                      )
                    : undefined;
                const labels = new Set(
                    (live.labels ?? []).map((label) => label.toLowerCase()),
                );
                operation = 'reconcile_label';
                const again = await this.db.transaction(async (tx) => {
                    // A webhook, a newer run or another reconciler supersedes this read.
                    const locked = await tx.query(
                        `SELECT key FROM ${table} WHERE key=$1 AND revision=$2 FOR UPDATE`,
                        [key, row.revision],
                    );
                    if (!locked.length) return true;
                    if (
                        row.managed &&
                        row.managed.toLowerCase() !== name?.toLowerCase()
                    ) {
                        if (labels.has(row.managed.toLowerCase()))
                            await this.git.updateHumanReviewLabel(
                                { ...t, name: row.managed, add: false },
                                PlatformType.GITHUB,
                            );
                        await tx.query(
                            `UPDATE ${table} SET managed=NULL,revision=gen_random_uuid() WHERE key=$1`,
                            [key],
                        );
                        return true;
                    }
                    if (
                        name &&
                        !labels.has(name.toLowerCase()) &&
                        !(
                            row.dismissed?.execution === latest.uuid &&
                            row.dismissed?.name === name.toLowerCase()
                        )
                    ) {
                        // Commit ownership before writing to GitHub, so an ambiguous
                        // response or a crash still leaves a name to clean up.
                        if (!row.managed) {
                            await tx.query(
                                `UPDATE ${table} SET managed=$2,managed_head=$3,revision=gen_random_uuid() WHERE key=$1`,
                                [key, name, live.head.sha],
                            );
                        } else {
                            const outcome =
                                await this.git.updateHumanReviewLabel(
                                    {
                                        ...t,
                                        name,
                                        add: true,
                                        evaluatedAt: latest.createdAt,
                                    },
                                    PlatformType.GITHUB,
                                );
                            if (outcome === 'dismissed') {
                                await tx.query(
                                    `UPDATE ${table} SET managed=NULL,dismissed=$2,revision=gen_random_uuid() WHERE key=$1`,
                                    [
                                        key,
                                        {
                                            execution: latest.uuid,
                                            name: name.toLowerCase(),
                                        },
                                    ],
                                );
                                return true;
                            }
                            await tx.query(
                                `UPDATE ${table} SET revision=gen_random_uuid() WHERE key=$1`,
                                [key],
                            );
                        }
                        return true;
                    }
                    if (
                        !current &&
                        (live.state !== 'open' ||
                            latest?.status !== AutomationStatus.IN_PROGRESS)
                    )
                        await tx.query(`DELETE FROM ${table} WHERE key=$1`, [
                            key,
                        ]);
                    else
                        await tx.query(
                            `UPDATE ${table} SET failures=0,verify_lifecycle=false,next_check=now()+interval '5 minutes' WHERE key=$1`,
                            [key],
                        );
                    return false;
                });
                if (!again) return;
            }
        } catch (error) {
            if (!revision) {
                this.logger.error({
                    message: 'Could not read human review tracking',
                    context: HumanReviewReconciliationService.name,
                    metadata: { ...diagnostic(error, key, target), operation },
                });
                return;
            }
            const [rows] = await this.db
                .query(
                    `UPDATE ${table} SET failures=failures+1, next_check=CASE WHEN failures >= 9 THEN 'infinity'::timestamptz ELSE now()+make_interval(mins=>least(360, (1 << least(failures,9)))) END WHERE key=$1 AND revision=$2 RETURNING failures,target`,
                    [key, revision],
                )
                .catch((scheduleError: unknown) => {
                    this.logger.error({
                        message: 'Could not schedule human review retry',
                        context: HumanReviewReconciliationService.name,
                        metadata: {
                            ...diagnostic(scheduleError, key, target),
                            operation: 'schedule_retry',
                            originalCause: diagnostic(error, key, target)
                                .causeCode,
                        },
                    });
                    return [[]];
                });
            const failed = rows?.[0];
            if (!failed) return;

            this.logger.warn({
                message:
                    failed.failures >= 10
                        ? 'Human review reconciliation suspended until the next event'
                        : 'Human review reconciliation scheduled for retry',
                context: HumanReviewReconciliationService.name,
                metadata: {
                    ...diagnostic(error, key, failed.target),
                    operation,
                    failures: failed.failures,
                },
            });
        }
    }
}
