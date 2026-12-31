import { isHeavyReview } from '@libs/code-review/domain/review-mode';
import {
    HEAVY_MODE_PLAN_REQUIRED,
    isHeavyModePlanAllowed,
} from '@libs/ee/heavy-mode/heavy-mode-plan';
import {
    ILicenseService,
    LICENSE_SERVICE_TOKEN,
} from '@libs/ee/license/interfaces/license.interface';
import { Injectable, Inject } from '@nestjs/common';
import { IdGenerator } from '@libs/core/utils/id-generator';
import { createLogger } from '@libs/core/log/logger';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { normalizeReviewDirective } from '@libs/common/utils/codeManagement/codeCommentMarkers';
import {
    CliReviewInput,
    CliReviewResponse,
} from '@libs/cli-review/domain/types/cli-review.types';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { IKodyRule } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { CliInputConverter } from '@libs/cli-review/infrastructure/converters/cli-input.converter';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { CliReviewPipelineContext } from '@libs/cli-review/pipeline/context/cli-review-pipeline.context';
import { CliReviewPipelineStrategy } from '@libs/cli-review/pipeline/strategy/cli-review-pipeline.strategy';
import { PipelineExecutor } from '@libs/core/infrastructure/pipeline/services/pipeline-executor.service';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { ParametersKey } from '@libs/core/domain/enums';
import {
    CodeReviewConfig,
    CodeReviewVersion,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { DeepPartial } from 'typeorm';
import { getDefaultKodusConfigFile } from '@libs/common/utils/validateCodeReviewConfigFile';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { PipelineError } from '@libs/core/infrastructure/pipeline/interfaces/pipeline-context.interface';
import {
    IAutomationExecutionService,
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { IAutomationExecution } from '@libs/automation/domain/automationExecution/interfaces/automation-execution.interface';
import {
    ITeamAutomationService,
    TEAM_AUTOMATION_SERVICE_TOKEN,
} from '@libs/automation/domain/teamAutomation/contracts/team-automation.service';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { deepMerge } from '@libs/common/utils/deep';
import { resolveKodyLearningSettings } from '@libs/common/utils/kody-rules/kody-learning-settings';
import {
    IKodyRulesService,
    KODY_RULES_SERVICE_TOKEN,
} from '@libs/kodyRules/domain/contracts/kodyRules.service.contract';
import { KodyRulesValidationService } from '@libs/ee/kodyRules/service/kody-rules-validation.service';
import { CodeReviewPipelineObserver } from '@libs/code-review/infrastructure/observers/code-review-pipeline.observer';
import {
    CODE_BASE_CONFIG_SERVICE_TOKEN,
    ICodeBaseConfigService,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import { CodeReviewParameter } from '@libs/core/infrastructure/config/types/general/codeReviewConfig.type';
import {
    FileChange,
    ReviewMode,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';

interface GitContext {
    remote?: string;
    branch?: string;
    commitSha?: string;
    /**
     * Merge-base between HEAD and the upstream default branch on the user's
     * machine (git merge-base HEAD origin/main). Used by the sandbox stage
     * to checkout a commit that exists on the remote and apply the local
     * diff on top — works when the branch isn't pushed yet.
     */
    mergeBaseSha?: string;
    /**
     * Optional GitHub personal access token. Only meaningful in trial mode
     * (anonymous users have no stored credentials, so without this we can
     * only clone public repos). Held in memory for the pipeline run only —
     * never persisted to dataExecution / logs.
     */
    githubPat?: string;
    inferredPlatform?: PlatformType;
    cliVersion?: string;
}

interface ExecuteCliReviewAuthContext {
    mode: 'team-key' | 'personal';
    teamKeyId?: string;
    teamKeyName?: string;
    userId?: string;
    userEmail?: string;
}

interface ExecuteCliReviewInput {
    organizationAndTeamData: OrganizationAndTeamData;
    input: CliReviewInput;
    isTrialMode?: boolean;
    userEmail?: string;
    gitContext?: GitContext;
    cliAuth?: ExecuteCliReviewAuthContext;
}

/**
 * Use case for executing CLI code review
 * Orchestrates the conversion, pipeline execution, and response formatting
 */
@Injectable()
export class ExecuteCliReviewUseCase implements IUseCase {
    private readonly logger = createLogger(ExecuteCliReviewUseCase.name);

    constructor(
        private readonly converter: CliInputConverter,
        private readonly pipelineStrategy: CliReviewPipelineStrategy,
        private readonly codeManagementService: CodeManagementService,
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly automationExecutionService: IAutomationExecutionService,
        @Inject(TEAM_AUTOMATION_SERVICE_TOKEN)
        private readonly teamAutomationService: ITeamAutomationService,
        @Inject(KODY_RULES_SERVICE_TOKEN)
        private readonly kodyRulesService: IKodyRulesService,
        private readonly kodyRulesValidationService: KodyRulesValidationService,
        private readonly pipelineObserver: CodeReviewPipelineObserver,
        @Inject(CODE_BASE_CONFIG_SERVICE_TOKEN)
        private readonly codeBaseConfigService: ICodeBaseConfigService,
        @Inject(LICENSE_SERVICE_TOKEN)
        private readonly licenseService: ILicenseService,
    ) {}

    async execute(params: ExecuteCliReviewInput): Promise<CliReviewResponse> {
        const {
            organizationAndTeamData,
            input,
            isTrialMode = false,
            userEmail,
            gitContext,
            cliAuth,
        } = params;
        const correlationId = IdGenerator.correlationId();
        const startTime = Date.now();
        let execution: IAutomationExecution | null = null;

        try {
            const isFastMode = input.config?.fast === true;

            this.logger.log({
                message: 'Starting CLI review',
                context: ExecuteCliReviewUseCase.name,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    teamId: organizationAndTeamData.teamId,
                    correlationId,
                    isTrialMode,
                    isFastMode,
                    filesCount: input.config?.files?.length || 0,
                },
            });

            // 1. Create automation execution for tracking (skipped in trial
            //    mode — trial requests have teamId='trial' which is not a
            //    valid UUID and would fail the team_automations lookup with
            //    QueryFailedError: invalid input syntax for type uuid).
            execution = isTrialMode
                ? null
                : await this.createAutomationExecution(
                      organizationAndTeamData,
                      correlationId,
                      userEmail,
                      gitContext,
                      cliAuth,
                  );

            // 2. Convert CLI input to FileChange[]
            const changedFiles = this.converter.convertToFileChanges(input);

            if (changedFiles.length === 0) {
                this.logger.warn({
                    message: 'No files to analyze after conversion',
                    context: ExecuteCliReviewUseCase.name,
                    metadata: {
                        correlationId,
                        organizationId: organizationAndTeamData?.organizationId,
                    },
                });

                return {
                    summary: 'No files to analyze',
                    issues: [],
                    filesAnalyzed: 0,
                    duration: Date.now() - startTime,
                };
            }

            // 3. Load or create config and resolve repository
            const {
                config: codeReviewConfig,
                repositoryId: resolvedRepoId,
                repositoryName: resolvedRepoName,
                reviewBaseRef,
            } = isTrialMode
                ? {
                      config: this.getDefaultConfig(),
                      repositoryId: 'global',
                      repositoryName: null,
                      reviewBaseRef: undefined,
                  }
                : await this.loadUserConfigWithRules(
                      organizationAndTeamData,
                      gitContext,
                      changedFiles,
                  );

            // 4. Create pipeline context
            //    When --fast is set, force the CLI-specific fast review mode
            //    on the resolved config so the agent orchestrator uses the
            //    capped step budget and skips heavy passes.
            const effectiveConfig = isFastMode
                ? { ...codeReviewConfig, reviewMode: 'fast' as const }
                : codeReviewConfig;

            // Heavy mode: the M3 lenses run next to the generalist. The flag
            // asked for, else the review mode in settings; a --fast review
            // runs fast only. A trial review never runs heavy, and heavy runs
            // on Teams and Enterprise only: elsewhere the review runs Balanced
            // and says why. The CLI has no Ultra: a team set to Ultra gets
            // the heavy review each of its models runs.
            const heavyAsked =
                !isTrialMode &&
                isHeavyReview(
                    input.config?.heavy
                        ? 'heavy'
                        : input.config?.balanced
                          ? 'balanced'
                          : undefined,
                    effectiveConfig?.reviewMode === 'ultra'
                        ? 'heavy'
                        : effectiveConfig?.reviewMode,
                );
            const heavy =
                heavyAsked &&
                (await isHeavyModePlanAllowed(
                    this.licenseService,
                    organizationAndTeamData,
                    ExecuteCliReviewUseCase.name,
                ));
            const notices =
                heavyAsked && !heavy ? [HEAVY_MODE_PLAN_REQUIRED] : undefined;
            if (notices) {
                this.logger.log({
                    message:
                        'Heavy mode asked on a plan that is not Teams/Enterprise — the CLI review runs Balanced',
                    context: ExecuteCliReviewUseCase.name,
                    metadata: {
                        organizationId: organizationAndTeamData.organizationId,
                        teamId: organizationAndTeamData.teamId,
                        correlationId,
                    },
                });
            }

            const resolvedPlatform = await this.resolveCliPlatform(
                organizationAndTeamData,
                gitContext,
                isTrialMode,
            );

            // A matched repository's instructions and guides must come from
            // its default branch. Don't guess "main" if the lookup failed.
            const needsBaseRef =
                effectiveConfig.repoInstructionsEnabled ||
                (resolvedRepoId !== 'global' &&
                    effectiveConfig.knowledge?.length);
            const context: CliReviewPipelineContext = {
                // CLI-specific fields
                isFastMode,
                isTrialMode,
                startTime,
                correlationId,

                // Required by CodeReviewPipelineContext (dummy values for CLI)
                organizationAndTeamData,
                codeReviewConfig: effectiveConfig,
                changedFiles,
                // CLI equivalent of `@kody review focus on X` — same sanitize +
                // cap as the PR-comment path. Steers the finder when set.
                reviewDirective: normalizeReviewDirective(input.config?.focus),
                heavy,
                validSuggestions: [],
                discardedSuggestions: [],
                preparedFileContexts: [],

                // PR context - use resolved repository ID and name for kody rules filtering
                repository: {
                    id: resolvedRepoId,
                    name: resolvedRepoName ?? 'cli-review',
                    fullName: resolvedRepoName
                        ? `cli/${resolvedRepoName}`
                        : 'cli/cli-review',
                    private: false,
                    owner: 'cli',
                    html_url: '',
                    default_branch: 'main',
                } as any,
                branch: 'cli',
                pullRequest: {
                    number: 0,
                    // There is no pull request: a placeholder title reached
                    // the agents as the PR's title, and a Kody Rule about the
                    // title was judged against it (#2420).
                    title: '',
                    base: {
                        repo: { fullName: 'cli/cli-review' },
                        ref: needsBaseRef ? reviewBaseRef : 'main',
                    },
                    repository: {} as any,
                    isDraft: false,
                    stats: {
                        total_additions: 0,
                        total_deletions: 0,
                        total_files: changedFiles.length,
                        total_lines_changed: 0,
                    },
                } as any,
                teamAutomationId: 'cli-automation',
                origin: 'cli',
                action: 'review',
                platformType: resolvedPlatform as any,

                // Git context for cross-file analysis (CLI mode)
                gitContext: gitContext
                    ? {
                          remote: gitContext.remote,
                          branch: gitContext.branch,
                          commitSha: gitContext.commitSha,
                          mergeBaseSha: gitContext.mergeBaseSha,
                          // PAT propagated to sandbox only — NEVER persisted
                          // (see updateAutomationExecution / dataExecution.git).
                          githubPat: gitContext.githubPat,
                          inferredPlatform: gitContext.inferredPlatform,
                      }
                    : undefined,

                // Raw diff for the sandbox stage to `git apply` on top of the
                // merge-base SHA — recreates branches not yet pushed and
                // uncommitted working-tree changes inside the sandbox.
                cliRawDiff: input.diff,

                // Pipeline metadata — populate lastExecution with the real
                // AutomationExecution uuid so the pipeline observer uses
                // that (a valid uuid) instead of falling back to
                // `correlationId`, which for CLI is a `corr_xxx` string
                // and breaks uuid-typed queries.
                pipelineVersion: '1.0',
                errors: [] as PipelineError[],
                statusInfo: {
                    status: AutomationStatus.IN_PROGRESS,
                },
                pipelineMetadata: execution?.uuid
                    ? {
                          lastExecution: {
                              uuid: execution.uuid,
                          },
                      }
                    : undefined,
            };

            // 5. Execute pipeline
            const pipelineExecutor =
                new PipelineExecutor<CliReviewPipelineContext>();
            const stages = this.pipelineStrategy.configureStages();
            const pipelineName = this.pipelineStrategy.getPipelineName();

            const result = await pipelineExecutor.execute(
                context,
                stages,
                pipelineName,
                undefined,
                undefined,
                [this.pipelineObserver],
            );

            // 6. Return formatted response
            if (!result.cliResponse) {
                throw new Error('Pipeline did not generate CLI response');
            }

            // 7. Update execution as completed
            if (execution) {
                await this.updateAutomationExecution(
                    execution,
                    AutomationStatus.SUCCESS,
                    {
                        filesAnalyzed: changedFiles.length,
                        issuesFound: result.cliResponse.issues.length,
                        duration: result.cliResponse.duration,
                        repositoryResolution: {
                            resolvedRepositoryId: resolvedRepoId,
                            resolvedRepositoryName: resolvedRepoName,
                            matchedByRemote: resolvedRepoId !== 'global',
                            gitRemote: gitContext?.remote ?? null,
                        },
                    },
                    resolvedRepoId !== 'global' ? resolvedRepoId : undefined,
                );
            }

            this.logger.log({
                message: 'CLI review completed successfully',
                context: ExecuteCliReviewUseCase.name,
                metadata: {
                    correlationId,
                    organizationId: organizationAndTeamData?.organizationId,
                    issuesFound: result.cliResponse.issues.length,
                    duration: result.cliResponse.duration,
                },
            });

            return notices
                ? {
                      ...result.cliResponse,
                      notices: [
                          ...(result.cliResponse.notices ?? []),
                          ...notices,
                      ],
                  }
                : result.cliResponse;
        } catch (error) {
            // Update execution as failed
            if (execution) {
                await this.updateAutomationExecution(
                    execution,
                    AutomationStatus.ERROR,
                    { error: error?.message || 'Unknown error' },
                );
            }

            this.logger.error({
                message: 'Error executing CLI review',
                error,
                context: ExecuteCliReviewUseCase.name,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    teamId: organizationAndTeamData.teamId,
                    correlationId,
                },
            });
            throw error;
        }
    }

    /**
     * Use the PR review's merge for instructions, review mode, custom agents
     * and their linked skills and docs. Without a PR, the git host's default
     * branch supplies the base ref. If the lookup fails, keep stored settings.
     */
    private async resolveRepoScopedSettings(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { id: string; name?: string | null },
        parameter: CodeReviewParameter,
        changedFiles: FileChange[],
    ): Promise<{
        enabled: boolean;
        baseRef?: string;
        reviewMode?: ReviewMode;
        customAgents?: CodeReviewParameter['configs']['customAgents'];
        knowledge?: CodeReviewParameter['configs']['knowledge'];
    }> {
        const stored = resolveKodyLearningSettings(
            parameter,
            repository.id,
        ).repoInstructionsEnabled;
        const repoConfig = parameter?.repositories?.find(
            (repo) => repo.id === repository.id,
        )?.configs;
        const storedReviewMode =
            repoConfig?.reviewMode ?? parameter?.configs?.reviewMode;
        // Each stored list replaces Global in full, including an empty list.
        const settings = {
            enabled: stored,
            reviewMode: storedReviewMode,
            customAgents:
                repoConfig?.customAgents ?? parameter?.configs?.customAgents,
            knowledge: repoConfig?.knowledge ?? parameter?.configs?.knowledge,
        };
        if (!repository.id || repository.id === 'global') {
            return settings;
        }
        const metadata = {
            organizationAndTeamData,
            repositoryId: repository.id,
        };

        let defaultBranch: string | undefined;
        try {
            defaultBranch =
                (await this.codeManagementService.getDefaultBranch({
                    organizationAndTeamData,
                    repository: { id: repository.id, name: repository.name },
                })) || undefined;
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not resolve the default branch for the CLI review',
                context: ExecuteCliReviewUseCase.name,
                error,
                metadata,
            });
        }
        if (!defaultBranch) {
            return settings;
        }

        try {
            const merged =
                await this.codeBaseConfigService.getMergedCodeReviewConfigs(
                    organizationAndTeamData,
                    { id: repository.id, name: repository.name ?? '' },
                    parameter,
                    defaultBranch,
                    changedFiles,
                );
            settings.enabled = merged?.repoInstructionsEnabled === true;
            settings.reviewMode = merged?.reviewMode ?? storedReviewMode;
            settings.customAgents =
                merged?.customAgents ?? settings.customAgents;
            settings.knowledge = merged?.knowledge ?? settings.knowledge;
        } catch (error) {
            this.logger.warn({
                message:
                    "Could not merge kodus-config.yml and directory settings for the CLI review; using the repository's stored settings",
                context: ExecuteCliReviewUseCase.name,
                error,
                metadata: { ...metadata, stored, storedReviewMode },
            });
        }
        return {
            ...settings,
            baseRef:
                settings.enabled || settings.knowledge?.length
                    ? defaultBranch
                    : undefined,
        };
    }

    /**
     * Platform backing this CLI review.
     *
     * The CLI infers it from the remote's hostname, which only works for the
     * known SaaS hosts — every self-managed instance (GitLab CE/EE, Bitbucket
     * Server, Forgejo, GHES) arrives undefined. This used to fall back to the
     * literal 'github', which is doubly wrong: it names a platform the
     * organization may not use, and it does not even match PlatformType.GITHUB
     * ('GITHUB'), so the repository lookup it feeds could never hit (#1541).
     *
     * Ask the team's connected integration instead — the same fallback the
     * CodeManagementService methods apply when the caller names no platform.
     */
    private async resolveCliPlatform(
        organizationAndTeamData: OrganizationAndTeamData,
        gitContext?: GitContext,
        isTrialMode?: boolean,
    ): Promise<PlatformType | undefined> {
        if (gitContext?.inferredPlatform) {
            return gitContext.inferredPlatform;
        }

        // Anonymous traffic has no integration row to look up.
        if (isTrialMode) {
            return undefined;
        }

        try {
            return (
                (await this.codeManagementService.getTypeIntegration(
                    organizationAndTeamData,
                )) ?? undefined
            );
        } catch (error) {
            this.logger.warn({
                message: 'Could not resolve the platform for the CLI review',
                context: ExecuteCliReviewUseCase.name,
                error,
                metadata: { organizationAndTeamData },
            });
            return undefined;
        }
    }

    /**
     * Load user's code review configuration from database,
     * including kody rules resolved for the repository matched by git remote.
     */
    private async loadUserConfigWithRules(
        organizationAndTeamData: OrganizationAndTeamData,
        gitContext?: GitContext,
        changedFiles: FileChange[] = [],
    ): Promise<{
        config: CodeReviewConfig;
        repositoryId: string;
        repositoryName: string | null;
        reviewBaseRef?: string;
    }> {
        try {
            const [params, kodyRulesEntity] = await Promise.all([
                this.parametersService.findByKey(
                    ParametersKey.CODE_REVIEW_CONFIG,
                    organizationAndTeamData,
                ),
                // Deleted rules never apply and do not count toward the plan's
                // active cap, so the review does not load them (as in
                // codeBaseConfig).
                this.kodyRulesService.findLiveRulesByOrganizationId(
                    organizationAndTeamData.organizationId,
                ),
            ]);

            if (!params) {
                this.logger.warn({
                    message: 'No config found in database, using defaults',
                    context: ExecuteCliReviewUseCase.name,
                    metadata: { organizationAndTeamData },
                });
                return {
                    config: this.getDefaultConfig(),
                    repositoryId: 'global',
                    repositoryName: null,
                };
            }

            const paramObj = params.toObject();
            const config =
                paramObj.configValue?.configs || this.getDefaultConfig();
            const normalizedConfig = this.normalizeCliConfig(
                config,
                this.getDefaultConfig(),
            );

            // Resolve repositoryId and repositoryName from git remote URL
            const { id: repositoryId, name: repositoryName } =
                this.resolveRepositoryFromRemote(
                    gitContext?.remote,
                    paramObj.configValue?.repositories,
                );

            // Fail-safe: a CLI review is still a review — reconcile the rules'
            // lock state with the current plan before applying them, in case
            // the plan-change webhook was missed. Reuses the entity already
            // loaded above; no `limited` here, so the sync resolves the plan.
            const syncedEntity =
                await this.kodyRulesService.syncRulesWithPlanLimit(
                    organizationAndTeamData,
                    { entity: kodyRulesEntity },
                );
            const effectiveRules =
                (syncedEntity ?? kodyRulesEntity)?.toObject()?.rules || [];

            const { standardRules, memoryRules } =
                await this.rulesForRepository(
                    organizationAndTeamData,
                    effectiveRules,
                    { id: repositoryId, name: repositoryName },
                );

            if (standardRules.length > 0 || memoryRules.length > 0) {
                this.logger.log({
                    message: 'Kody rules loaded for CLI review',
                    context: ExecuteCliReviewUseCase.name,
                    metadata: {
                        organizationId: organizationAndTeamData.organizationId,
                        repositoryId,
                        repositoryName,
                        standardRulesCount: standardRules.length,
                        memoryRulesCount: memoryRules.length,
                        gitRemote: gitContext?.remote,
                    },
                });
            }

            const repoScoped = await this.resolveRepoScopedSettings(
                organizationAndTeamData,
                { id: repositoryId, name: repositoryName },
                paramObj.configValue,
                changedFiles,
            );

            return {
                config: {
                    ...normalizedConfig,
                    languageResultPrompt:
                        typeof (normalizedConfig as any)
                            .languageResultPrompt === 'string'
                            ? (normalizedConfig as any).languageResultPrompt
                            : 'en-US',
                    kodyRules: standardRules,
                    kodyMemoryRules: memoryRules,
                    // Resolved as PR reviews resolve them; the rest of this
                    // config is global only.
                    repoInstructionsEnabled: repoScoped.enabled,
                    customAgents: repoScoped.customAgents,
                    knowledge: repoScoped.knowledge,
                    reviewMode:
                        repoScoped.reviewMode ??
                        (normalizedConfig as any).reviewMode,
                } as any as CodeReviewConfig,
                repositoryId,
                repositoryName,
                reviewBaseRef: repoScoped.baseRef,
            };
        } catch (error) {
            this.logger.warn({
                message: 'Error loading config from database, using defaults',
                error,
                context: ExecuteCliReviewUseCase.name,
                metadata: { organizationAndTeamData },
            });
            return {
                config: this.getDefaultConfig(),
                repositoryId: 'global',
                repositoryName: null,
            };
        }
    }

    /**
     * The rules this review applies. A connection's own global rules review
     * only that connection's repositories, so the repository's connection is
     * looked up when the key names none.
     */
    private async rulesForRepository(
        organizationAndTeamData: OrganizationAndTeamData,
        rules: Partial<IKodyRule>[],
        repository: { id: string; name: string | null },
    ) {
        const integrationId =
            organizationAndTeamData.integrationId ??
            (repository.id !== 'global'
                ? await this.codeManagementService.connectionIdFor(
                      organizationAndTeamData,
                      {
                          id: repository.id,
                          ...(repository.name ? { name: repository.name } : {}),
                      },
                  )
                : undefined);
        return this.kodyRulesValidationService.filterKodyRules(
            rules,
            repository.id,
            undefined,
            undefined,
            integrationId,
        );
    }

    /**
     * Resolve the repository id and name by matching the git remote URL against
     * configured repositories. Falls back to 'global' if no match is found,
     * which ensures global rules are still applied.
     */
    private resolveRepositoryFromRemote(
        remote?: string,
        repositories?: Array<{ id: string; name: string; http_url?: string }>,
    ): { id: string; name: string | null } {
        if (!remote || !repositories?.length) {
            return { id: 'global', name: null };
        }

        const normalizedRemote = this.normalizeGitUrl(remote);

        for (const repo of repositories) {
            if (
                repo.http_url &&
                this.normalizeGitUrl(repo.http_url) === normalizedRemote
            ) {
                this.logger.log({
                    message: 'Repository matched from git remote',
                    context: ExecuteCliReviewUseCase.name,
                    metadata: {
                        repositoryId: repo.id,
                        repositoryName: repo.name,
                        remote,
                    },
                });
                return { id: repo.id, name: repo.name };
            }
        }

        // Fallback: try matching by repo name extracted from remote
        const repoName = this.extractRepoNameFromRemote(remote);
        if (repoName) {
            const match = repositories.find(
                (repo) => repo.name?.toLowerCase() === repoName.toLowerCase(),
            );
            if (match) {
                this.logger.log({
                    message:
                        'Repository matched from git remote by name fallback',
                    context: ExecuteCliReviewUseCase.name,
                    metadata: {
                        repositoryId: match.id,
                        repositoryName: match.name,
                        remote,
                    },
                });
                return { id: match.id, name: match.name };
            }
        }

        this.logger.warn({
            message:
                'Could not match git remote to any configured repository, using global rules only',
            context: ExecuteCliReviewUseCase.name,
            metadata: {
                remote,
                configuredRepos: repositories.map((r) => ({
                    id: r.id,
                    name: r.name,
                    http_url: r.http_url,
                })),
            },
        });

        return { id: 'global', name: null };
    }

    /**
     * Normalize a git URL for comparison by stripping protocol, auth,
     * trailing slashes, and .git suffix.
     */
    private normalizeGitUrl(url: string): string {
        return url
            .trim()
            .toLowerCase()
            .replace(/^(?:https?:\/\/|git@|ssh:\/\/)/, '')
            .replace(/:(?!\/)/, '/')
            .replace(/\.git$/, '')
            .replace(/\/+$/, '');
    }

    /**
     * Extract repository name from a git remote URL.
     * Handles HTTPS and SSH formats.
     */
    private extractRepoNameFromRemote(remote: string): string | null {
        // Strip trailing .git and slashes, then split by / or : to get last segment
        const normalized = remote.replace(/\.git$/, '').replace(/\/+$/, '');
        const parts = normalized.split(/[/:]/).filter(Boolean);
        if (parts.length >= 2) {
            return parts[parts.length - 1];
        }
        return null;
    }

    private normalizeCliConfig(
        config: DeepPartial<CodeReviewConfig>,
        defaults: CodeReviewConfig,
    ): DeepPartial<CodeReviewConfig> {
        const base = defaults as DeepPartial<CodeReviewConfig>;
        const merged = deepMerge(
            base,
            config || {},
        ) as DeepPartial<CodeReviewConfig>;

        merged.codeReviewVersion = CodeReviewVersion.v2;

        const reviewOptions = merged.reviewOptions || {};
        merged.reviewOptions = {
            bug: !!reviewOptions.bug,
            performance: !!reviewOptions.performance,
            security: !!reviewOptions.security,
            cross_file: !!reviewOptions.cross_file,
        } as any;

        return merged;
    }

    /**
     * Get default code review configuration
     * For trial mode, force Gemini 2.5 Flash (cheaper and faster)
     */
    private getDefaultConfig(): CodeReviewConfig {
        const defaults = getDefaultKodusConfigFile();

        const config = {
            ...defaults,
            automatedReviewActive: true,
            pullRequestApprovalActive: false,
            languageResultPrompt: 'en-US',
        } as any as CodeReviewConfig;

        // NOTE: config.llmProvider is never read by the review pipeline (the
        // model is resolved from the org's BYOK slot, or the managed DeepSeek
        // default for trial via trialDefaultModel). The old "force Gemini Flash
        // for trial" assignment here did nothing and was removed.
        return config;
    }

    /**
     * Create automation execution for tracking CLI reviews
     */
    private async createAutomationExecution(
        organizationAndTeamData: OrganizationAndTeamData,
        correlationId: string,
        userEmail?: string,
        gitContext?: GitContext,
        cliAuth?: ExecuteCliReviewAuthContext,
    ): Promise<IAutomationExecution | null> {
        try {
            const teamAutomations = await this.teamAutomationService.find({
                team: { uuid: organizationAndTeamData.teamId },
                status: true,
            });

            return await this.automationExecutionService.create({
                status: AutomationStatus.IN_PROGRESS,
                origin: 'cli',
                ...(teamAutomations?.[0]?.uuid && {
                    teamAutomation: { uuid: teamAutomations[0].uuid },
                }),
                dataExecution: {
                    type: 'CLI_REVIEW',
                    correlationId,
                    userEmail,
                    organizationAndTeamData,
                    git: gitContext
                        ? {
                              remote: gitContext.remote,
                              branch: gitContext.branch,
                              commitSha: gitContext.commitSha,
                              mergeBaseSha: gitContext.mergeBaseSha,
                              inferredPlatform: gitContext.inferredPlatform,
                          }
                        : undefined,
                    cliVersion: gitContext?.cliVersion,
                    // Auth provenance: identifies the CLI key (by id+name) or
                    // the logged-in user. Never includes the secret material —
                    // the team key/JWT itself is gone by the time we get here.
                    cliAuth: cliAuth
                        ? {
                              mode: cliAuth.mode,
                              teamKeyId: cliAuth.teamKeyId,
                              teamKeyName: cliAuth.teamKeyName,
                              userId: cliAuth.userId,
                              userEmail: cliAuth.userEmail,
                          }
                        : undefined,
                },
            });
        } catch (error) {
            this.logger.error({
                message: 'Error creating automation execution for CLI review',
                error,
                context: ExecuteCliReviewUseCase.name,
                metadata: {
                    correlationId,
                    organizationId: organizationAndTeamData?.organizationId,
                    userEmail,
                    gitContext,
                },
            });
            return null;
        }
    }

    /**
     * Update automation execution status
     */
    private async updateAutomationExecution(
        execution: IAutomationExecution,
        status: AutomationStatus,
        resultData: Record<string, any>,
        repositoryId?: string,
    ): Promise<void> {
        try {
            await this.automationExecutionService.update(
                { uuid: execution.uuid },
                {
                    status,
                    ...(repositoryId && { repositoryId }),
                    dataExecution: {
                        ...execution.dataExecution,
                        ...resultData,
                    },
                },
            );
        } catch (error) {
            this.logger.error({
                message: 'Error updating automation execution',
                error,
                context: ExecuteCliReviewUseCase.name,
                metadata: { executionId: execution.uuid, status },
            });
        }
    }
}
