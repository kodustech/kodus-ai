import { isHumanReviewLabelName } from '@libs/code-review/domain/approval/human-review-label-name';
import { Inject, Injectable } from '@nestjs/common';
import { hasCompletePrFileList } from '@libs/code-review/domain/review-files';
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
    organizationAndTeamData: OrganizationAndTeamData;
    teamAutomationId: string;
    repository: { id: string; name: string; fullName?: string };
    prNumber: number;
    providerHost: string;
}

export function githubReviewHost(pullRequestUrl?: string) {
    const host =
        pullRequestUrl && URL.canParse(pullRequestUrl)
            ? new URL(pullRequestUrl).host
            : undefined;
    return host === 'api.github.com' ? 'github.com' : host;
}

const table = 'kodus_workflow.human_review_labels';
const targetKey = (t: HumanReviewTarget) =>
    JSON.stringify([
        t.organizationAndTeamData.organizationId,
        t.organizationAndTeamData.teamId,
        PlatformType.GITHUB,
        t.providerHost,
        t.repository.id,
        t.prNumber,
    ]);

@Injectable()
export class HumanReviewLabelsService {
    private readonly logger = createLogger(HumanReviewLabelsService.name);

    constructor(
        private readonly db: DataSource,
        private readonly git: CodeManagementService,
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly executions: IAutomationExecutionService,
        @Inject(CODE_BASE_CONFIG_SERVICE_TOKEN)
        private readonly configs: ICodeBaseConfigService,
    ) {}

    async refresh(target: HumanReviewTarget, track: boolean) {
        const key = targetKey(target);
        try {
            const rows = track
                ? await this.db.query(
                      `INSERT INTO ${table}(key,target) VALUES ($1,$2)
                        ON CONFLICT (key) DO UPDATE SET target=excluded.target, revision=gen_random_uuid(), next_check=now()
                        RETURNING key`,
                      [key, target],
                  )
                : await this.db.query(
                      `UPDATE ${table} SET revision=gen_random_uuid(), next_check=now() WHERE key=$1 RETURNING key`,
                      [key],
                  );
            if (rows.length) await this.reconcile(key);
        } catch {
            this.logger.error({
                message: 'Could not schedule human review label reconciliation',
                context: HumanReviewLabelsService.name,
            });
        }
    }

    async retryDue() {
        const rows: { key: string }[] = await this.db.query(
            `SELECT key FROM ${table} WHERE next_check <= now() ORDER BY next_check LIMIT 100`,
        );
        for (const row of rows) await this.reconcile(row.key);
    }

    private async labelName(
        target: HumanReviewTarget,
        headSha: string,
        baseSha: string,
        changedFilesCount?: number,
    ) {
        let config = await this.configs.getApprovalLabelConfig(
            target.organizationAndTeamData,
            target.repository,
            [],
        );
        if (config.reviewSettingsError)
            throw new Error('Approval settings unavailable');
        if (config.approvalSettingsMayVaryByDirectory) {
            const files = await this.git.getFilesByPullRequestId(
                { ...target, headSha, baseSha },
                PlatformType.GITHUB,
            );
            if (
                changedFilesCount === undefined ||
                !hasCompletePrFileList(files, changedFilesCount)
            )
                throw new Error('Current PR paths unavailable');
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
            throw new Error('Approval settings unavailable');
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

    private async reconcile(key: string) {
        try {
            for (let pass = 0; pass < 6; pass++) {
                const [row]: {
                    target: HumanReviewTarget;
                    managed: string | null;
                    revision: string;
                }[] = await this.db.query(
                    `SELECT target,managed,revision FROM ${table} WHERE key=$1`,
                    [key],
                );
                if (!row) return;
                const t = row.target;
                const latest =
                    await this.executions.findLatestExecutionByFilters(
                        {
                            teamAutomation: { uuid: t.teamAutomationId },
                            repositoryId: t.repository.id,
                            pullRequestNumber: t.prNumber,
                        },
                        {
                            rethrow: true,
                            repositoryInstance: {
                                platform: PlatformType.GITHUB,
                                host: t.providerHost,
                            },
                        },
                    );
                const ready =
                    latest?.status === AutomationStatus.SUCCESS &&
                    latest.dataExecution?.platformType ===
                        PlatformType.GITHUB &&
                    latest.dataExecution?.providerHost === t.providerHost &&
                    latest.dataExecution?.humanReview;
                const live = await this.git.getPullRequest(
                    { ...t, includeLabels: true },
                    PlatformType.GITHUB,
                );
                if (
                    !live?.head?.sha ||
                    !Array.isArray(live.labels) ||
                    new URL(live.prURL).host !== t.providerHost
                )
                    throw new Error('GitHub PR snapshot unavailable');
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
                          live.changedFilesCount,
                      )
                    : undefined;
                const labels = new Set(
                    live.labels.map((label) => label.toLowerCase()),
                );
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
                    if (name && !labels.has(name.toLowerCase())) {
                        // Commit ownership before writing to GitHub, so an ambiguous
                        // response or a crash still leaves a name to clean up.
                        if (!row.managed) {
                            await tx.query(
                                `UPDATE ${table} SET managed=$2,revision=gen_random_uuid() WHERE key=$1`,
                                [key, name],
                            );
                        } else {
                            await this.git.updateHumanReviewLabel(
                                { ...t, name, add: true },
                                PlatformType.GITHUB,
                            );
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
                            `UPDATE ${table} SET next_check=now()+interval '5 minutes' WHERE key=$1`,
                            [key],
                        );
                    return false;
                });
                if (!again) return;
            }
        } catch {
            await this.db.query(
                `UPDATE ${table} SET next_check=now()+interval '1 minute' WHERE key=$1`,
                [key],
            );
            this.logger.warn({
                message: 'GitHub human review label reconciliation will retry',
                context: HumanReviewLabelsService.name,
            });
        }
    }
}
