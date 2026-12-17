import { Inject, Injectable } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import {
    AutomationMessage,
    AutomationStatus,
} from '@libs/automation/domain/automation/enum/automation-status';
import {
    IPullRequestManagerService,
    PULL_REQUEST_MANAGER_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import { ignoredFilesForCustomAgents } from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-scope';
import { customAgentsLinkASpec } from '@libs/code-review/infrastructure/agents/knowledge/spec-pattern';
import { createGlobMatcher } from '@libs/common/utils/glob-utils';
import { buildPatchLineLimitWarning } from '@libs/code-review/infrastructure/agents/engine/review-warnings';
import {
    convertToUnifiedDiffWithLineNumbers,
    exceedsPatchLineLimit,
    handlePatchDeletions,
    MAX_PATCH_LINES,
} from '@libs/common/utils/patch';
import { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { BasePipelineStage } from '@libs/core/infrastructure/pipeline/abstracts/base-stage.abstract';
import { PipelineReasons } from '@libs/core/infrastructure/pipeline/constants/pipeline-reasons.const';
import { StageVisibility } from '@libs/core/infrastructure/pipeline/enums/stage-visibility.enum';
import { IStageValidationResult } from '@libs/core/infrastructure/pipeline/interfaces/stage-result.interface';
import { StageMessageHelper } from '@libs/core/infrastructure/pipeline/utils/stage-message.helper';
import { KodyRulesScope } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { MAX_REVIEW_FILES, SkipReason } from '../constants/skip-reason';
import { reviewedBaseOf } from '@libs/code-review/utils/reviewed-commit';

@Injectable()
export class FetchChangedFilesStage extends BasePipelineStage<CodeReviewPipelineContext> {
    stageName = 'FetchChangedFilesStage';
    readonly visibility = StageVisibility.PRIMARY;
    readonly label = 'Loading Files Context';

    private readonly logger = createLogger(FetchChangedFilesStage.name);
    /** Hard ceiling for the legacy engine (no chunking).
     *  Lowered from 500 → 350 after the 2026-05-13 rate-limit incident:
     *  PRs in the 351-500 range hit GitHub /contents once per file with
     *  no shared cache, dominating quota during commercial hours. The
     *  agent engine (with sandbox) doesn't suffer from this and keeps
     *  its higher ceiling. */
    private static readonly LEGACY_MAX_FILES = 350;
    /** Higher ceiling for the agent engine, which chunks by token budget.
     *  Still bounded to prevent abuse (huge auto-generated PRs). */
    private static readonly AGENT_MAX_FILES = MAX_REVIEW_FILES;
    /** Files matched against `ignorePaths` between event-loop yields. */
    private static readonly SPLIT_YIELD_EVERY = 500;

    constructor(
        @Inject(PULL_REQUEST_MANAGER_SERVICE_TOKEN)
        private pullRequestHandlerService: IPullRequestManagerService,
    ) {
        super();
    }

    protected async executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        if (!context.codeReviewConfig) {
            this.logger.error({
                message: 'No config found in context',
                context: this.stageName,
                metadata: {
                    prNumber: context?.pullRequest?.number,
                    repositoryName: context?.repository?.name,
                },
            });

            return this.updateContext(context, (draft) => {
                draft.statusInfo = {
                    status: AutomationStatus.SKIPPED,
                    message: AutomationMessage.NO_CONFIG_IN_CONTEXT,
                };
            });
        }

        // Reutilizar arquivos do ResolveConfigStage se disponíveis, caso contrário buscar
        let filesToProcess = context.preliminaryFiles;
        const forceFullRerun = Boolean(
            context.pipelineMetadata?.forceFullRerun,
        );
        const baseCommit = forceFullRerun
            ? undefined
            : context?.lastExecution?.lastAnalyzedCommit;

        if (!filesToProcess || filesToProcess.length === 0) {
            this.logger.log({
                message: `No preliminary files in context, fetching from API for PR#${context.pullRequest.number}`,
                context: this.stageName,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    repository: context.repository.name,
                },
            });

            filesToProcess =
                await this.pullRequestHandlerService.getChangedFilesMetadata(
                    context.organizationAndTeamData,
                    context.repository,
                    context.pullRequest,
                    baseCommit,
                    reviewedBaseOf(context.lastExecution),
                );
        }

        const ignorePaths = context.codeReviewConfig.ignorePaths || [];
        const { kept: filteredFiles, ignored: ignoredList } =
            await this.splitIgnoredFiles(filesToProcess || [], ignorePaths);
        const filesToAnalyze = filteredFiles;
        // Ignored files a custom agent still reviews (#2172): they keep a
        // review alive on their own and count toward its ceiling.
        const filesForCustomAgents = ignoredFilesForCustomAgents(
            context,
            ignoredList,
        );

        const validation = this.validateFiles(
            filesToProcess,
            filesToAnalyze,
            filesForCustomAgents,
            ignorePaths,
            FetchChangedFilesStage.AGENT_MAX_FILES,
        );

        if (!validation.canProceed) {
            const { message, technicalReason, metadata, reasonKey } =
                validation.details || {};

            this.logger.warn({
                message: `Skipping code review for PR#${context.pullRequest.number} - ${message}`,
                context: FetchChangedFilesStage.name,
                metadata: {
                    organizationAndTeamData: context?.organizationAndTeamData,
                    filesCount: filesToAnalyze?.length || 0,
                    totalFilesBeforeFilter: filesToProcess?.length || 0,
                    ignorePaths,
                    technicalReason,
                    reasonKey,
                    customAgentRiskSkips: context.customAgentRiskSkips,
                    ...metadata,
                },
            });

            return this.updateContext(context, (draft) => {
                draft.statusInfo = {
                    status: AutomationStatus.SKIPPED,
                    message: withConditionSkipNote(
                        message,
                        context.customAgentRiskSkips,
                    ),
                    reasonKey,
                };
                draft.ignoredFiles = ignoredList?.map((f) => f.filename) || [];
                draft.ignoredFileChanges =
                    ignoredList?.filter((f) => f.status !== 'removed') || [];
            });
        }

        this.logger.log({
            message: `Found ${filesToAnalyze.length} files to analyze for PR#${context.pullRequest.number} (${filesToProcess?.length || 0} total, ${(filesToProcess?.length || 0) - filteredFiles.length} ignored)`,
            context: this.stageName,
            metadata: {
                organizationAndTeamData: context.organizationAndTeamData,
                repository: context.repository.name,
                pullRequestNumber: context.pullRequest.number,
                filesCount: filesToAnalyze.length,
                totalFilesBeforeFilter: filesToProcess?.length || 0,
                ignoredFilesCount:
                    (filesToProcess?.length || 0) - filteredFiles.length,
            },
        });

        // Buscar conteúdo apenas dos arquivos filtrados (não ignorados)
        const filesWithContent =
            await this.pullRequestHandlerService.enrichFilesWithContent(
                context.organizationAndTeamData,
                context.repository,
                context.pullRequest,
                filesToAnalyze,
            );

        const cutAtLineLimit: string[] = [];
        const filesWithLineNumbers = this.prepareFilesWithLineNumbers(
            filesWithContent,
            cutAtLineLimit,
        );

        const stats = this.getStatsForPR(filesWithLineNumbers);

        // PR-level rules can need a file changed in an earlier round, and a
        // custom agent's spec counts only when the PR changes it (#2921), in
        // any round. Fetch names from the platform's full PR listing, inside
        // its existing cache. Only the selected round's patches and file
        // contents are analyzed. A first round's files are the full listing.
        const forPrRules = !!context.codeReviewConfig.kodyRules?.some(
            (rule) => rule.scope === KodyRulesScope.PULL_REQUEST,
        );
        const forSpecs = customAgentsLinkASpec(context.codeReviewConfig);
        let fullListing: string[] | undefined;
        if (baseCommit && (forPrRules || forSpecs)) {
            try {
                const full =
                    await this.pullRequestHandlerService.getChangedFilesMetadata(
                        context.organizationAndTeamData,
                        context.repository,
                        context.pullRequest,
                    );
                fullListing = full.map((file) => file.filename);
            } catch (error) {
                this.logger.warn({
                    message: forSpecs
                        ? "Could not list the full PR; specs are matched against this round's files"
                        : 'Could not list the full PR for PR-level rules',
                    context: this.stageName,
                    error,
                    metadata: {
                        ...context.organizationAndTeamData,
                        prNumber: context.pullRequest.number,
                        forPrRules,
                        forSpecs,
                    },
                });
            }
        }
        const prFilePaths = forPrRules ? fullListing : undefined;
        const specPullRequestFiles = forSpecs
            ? (fullListing ??
              (filesToProcess ?? []).map((file) => file.filename))
            : undefined;

        const ignoredFileChanges = await this.withContentForCustomAgents(
            context,
            ignoredList?.filter((f) => f.status !== 'removed') || [],
            filesForCustomAgents,
            cutAtLineLimit,
        );

        if (cutAtLineLimit.length > 0) {
            this.logger.warn({
                message: `Cut ${cutAtLineLimit.length} file diff(s) at ${MAX_PATCH_LINES} lines for PR#${context.pullRequest.number}`,
                context: this.stageName,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    repository: context.repository.name,
                    files: cutAtLineLimit,
                },
            });
        }

        return this.updateContext(context, (draft) => {
            draft.changedFiles = filesWithLineNumbers;
            draft.prFilePaths = prFilePaths;
            draft.specPullRequestFiles = specPullRequestFiles;
            draft.pullRequest.stats = stats;
            if (cutAtLineLimit.length > 0) {
                draft.reviewWarnings = [
                    ...(draft.reviewWarnings ?? []),
                    buildPatchLineLimitWarning({
                        filenames: cutAtLineLimit,
                        maxLines: MAX_PATCH_LINES,
                    }),
                ];
            }
            draft.ignoredFiles = ignoredList?.map((f) => f.filename) || [];
            draft.ignoredFileChanges = ignoredFileChanges;
        });
    }

    /**
     * A custom agent reviews an ignored file one of its include globs names
     * explicitly (#2172), so those files get content and line numbers as the
     * reviewed ones do; the rest stay as listed. Without such an agent
     * nothing more is fetched.
     */
    private async withContentForCustomAgents(
        context: CodeReviewPipelineContext,
        ignoredFileChanges: FileChange[],
        named: FileChange[],
        cutAtLineLimit: string[],
    ): Promise<FileChange[]> {
        if (!named.length) {
            return ignoredFileChanges;
        }
        const enriched = new Map(
            this.prepareFilesWithLineNumbers(
                await this.pullRequestHandlerService.enrichFilesWithContent(
                    context.organizationAndTeamData,
                    context.repository,
                    context.pullRequest,
                    named,
                ),
                cutAtLineLimit,
            ).map((file) => [file.filename, file]),
        );
        return ignoredFileChanges.map(
            (file) => enriched.get(file.filename) ?? file,
        );
    }

    /**
     * Splits the PR's files into the ones to review and the ignored ones
     * (removed, or matching `ignorePaths`), in one pass and in order.
     *
     * The default `ignorePaths` has ~1,100 patterns, so this is the one
     * per-file loop here that costs real CPU: an 8,319-file PR held the
     * event loop for 22s on the two passes it used to take (2026-11-23).
     * One pass, a matcher built once, and a yield every
     * SPLIT_YIELD_EVERY files keep the other jobs on this worker running
     * and the health check answered, however large the PR.
     */
    private async splitIgnoredFiles(
        files: FileChange[],
        ignorePaths: string[],
    ): Promise<{ kept: FileChange[]; ignored: FileChange[] }> {
        const isIgnored = createGlobMatcher(ignorePaths);
        const kept: FileChange[] = [];
        const ignored: FileChange[] = [];
        for (let i = 0; i < files.length; i++) {
            if (i > 0 && i % FetchChangedFilesStage.SPLIT_YIELD_EVERY === 0) {
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
            const file = files[i];
            if (file.status === 'removed' || isIgnored(file.filename)) {
                ignored.push(file);
            } else {
                kept.push(file);
            }
        }
        return { kept, ignored };
    }

    private validateFiles(
        filesToProcess: FileChange[],
        filteredFiles: FileChange[],
        filesForCustomAgents: FileChange[],
        ignorePaths: string[],
        maxFilesToAnalyze: number,
    ): IStageValidationResult {
        if (!filesToProcess || filesToProcess.length === 0) {
            return {
                canProceed: false,
                details: {
                    reasonCode: AutomationMessage.NO_FILES_IN_PR,
                    reasonKey: SkipReason.NO_FILES_CHANGED,
                    message: StageMessageHelper.skippedWithReason(
                        PipelineReasons.FILES.NO_CHANGES,
                    ),
                },
            };
        }

        if (!filteredFiles?.length && !filesForCustomAgents.length) {
            const ignoredFileNames = filesToProcess.map((f) => f.filename);
            const messageFiles = ignoredFileNames.slice(0, 5).join(', ');
            const suffix = ignoredFileNames.length > 5 ? '...' : '';

            return {
                canProceed: false,
                details: {
                    reasonCode: AutomationMessage.NO_FILES_AFTER_IGNORE,
                    reasonKey: SkipReason.ALL_FILES_IGNORED,
                    message: StageMessageHelper.skippedWithReason(
                        PipelineReasons.FILES.ALL_IGNORED,
                        `Ignored: ${messageFiles}${suffix}`,
                    ),
                    technicalReason: `Ignored files: ${ignoredFileNames.join(', ')}`,
                    metadata: { ignorePaths, ignoredFiles: ignoredFileNames },
                },
            };
        }

        const count = filteredFiles.length + filesForCustomAgents.length;
        if (count > maxFilesToAnalyze) {
            return {
                canProceed: false,
                details: {
                    reasonCode: AutomationMessage.TOO_MANY_FILES,
                    reasonKey: SkipReason.TOO_MANY_FILES,
                    message: StageMessageHelper.skippedWithReason(
                        PipelineReasons.FILES.TOO_MANY,
                        `Count: ${count}, Limit: ${maxFilesToAnalyze}`,
                    ),
                    technicalReason: `Count: ${count}, Limit: ${maxFilesToAnalyze}`,
                    metadata: {
                        count,
                        limit: maxFilesToAnalyze,
                    },
                },
            };
        }

        return { canProceed: true };
    }

    /** Names of the files whose diff was cut at MAX_PATCH_LINES are pushed
     *  to `cutAtLineLimit`. */
    private prepareFilesWithLineNumbers(
        files: FileChange[],
        cutAtLineLimit: string[],
    ): FileChange[] {
        if (!files?.length || files?.length === 0) {
            return [];
        }

        return files?.map((file) => {
            try {
                if (!file?.patch) {
                    return file;
                }

                const patchFormatted = handlePatchDeletions(
                    file.patch,
                    file.filename,
                    file.status,
                );

                if (!patchFormatted) {
                    return file;
                }

                const patchWithLinesStr = convertToUnifiedDiffWithLineNumbers(
                    patchFormatted,
                    file,
                );
                if (exceedsPatchLineLimit(patchFormatted)) {
                    cutAtLineLimit.push(file.filename);
                }

                return {
                    ...file,
                    patchWithLinesStr,
                };
            } catch (error) {
                this.logger.error({
                    message: `Error preparing line numbers for file "${file?.filename}"`,
                    error,
                    context: FetchChangedFilesStage.name,
                    metadata: {
                        filename: file?.filename,
                    },
                });
                return file;
            }
        });
    }

    private getStatsForPR(
        files: FileChange[],
    ): CodeReviewPipelineContext['pullRequest']['stats'] {
        let totalAdditions = 0;
        let totalDeletions = 0;

        files.forEach((file) => {
            totalAdditions += file.additions || 0;
            totalDeletions += file.deletions || 0;
        });

        return {
            total_additions: totalAdditions,
            total_deletions: totalDeletions,
            total_files: files.length,
            total_lines_changed: totalAdditions + totalDeletions,
        };
    }
}

/** The skip message, noting which run conditions kept custom agents out. */
function withConditionSkipNote(
    message: string | undefined,
    skips: ReadonlyArray<{ reason: string }> | undefined,
): string | undefined {
    const notes = [
        skips?.some((skip) => skip.reason.startsWith('risk-')) &&
            'Risk-conditioned agents require confirmed PR risk.',
        skips?.some((skip) => skip.reason.startsWith('condition ')) &&
            'Some agents run only on pull requests matching their conditions.',
    ].filter(Boolean);
    return notes.length ? [message, ...notes].filter(Boolean).join(' ') : message;
}
