import { api } from './api/index.js';
import { gitService } from './git.service.js';
import {
    repositoryFullName,
    resolveTeamRepository,
} from './team-repository.js';
import {
    userContextService,
    type UserContext,
} from './user-context.service.js';
import type { CentralizedPrMetadata } from '../types/config.js';
import { ApiError } from '../types/errors.js';
import type {
    ApprovalPolicy,
    CodeReviewScope,
    DefaultRiskRules,
    FormattedCodeReviewParameter,
    FormattedConfigLeaf,
    FormattedConfigLevel,
    FormattedConfigNode,
    LLMConfigStatus,
    RiskRule,
    SaveCodeReviewConfigParams,
    TestByokModelResult,
} from '../types/review-settings.js';
import { CommandError } from '../utils/command-errors.js';
import {
    REVIEW_SETTINGS,
    buildConfigDelta,
    parseReviewSettingValue,
    resolveReviewSetting,
    type ReviewSettingDefinition,
} from '../utils/review-settings-catalog.js';

export type SettingsScopeLevel = 'global' | 'repository' | 'directory';

export interface SettingsScope {
    level: SettingsScopeLevel;
    repositoryId?: string;
    repositoryName?: string;
    directoryId?: string;
    directoryPath?: string;
}

export interface SettingsTarget {
    /** 'global', '.', a repository id, name or owner/repo. */
    repository: string;
    directory?: string;
    team?: string;
}

export interface ResolvedSetting {
    key: string;
    section: ReviewSettingDefinition['section'];
    type: ReviewSettingDefinition['type'];
    value: unknown;
    level: FormattedConfigLevel;
    overriddenValue?: unknown;
    overriddenLevel?: FormattedConfigLevel;
}

export interface SettingsShowResult {
    team: string;
    scope: SettingsScope;
    model: ResolvedModel;
    kodusConfigFile?: string;
    settings: ResolvedSetting[];
}

export interface ResolvedModel {
    value: string;
    level: FormattedConfigLevel;
}

export type SettingsMutationResult = {
    team: string;
    scope: SettingsScope;
    key: string;
    value: unknown;
    /** Set when a kodus-config.yml in the repository overrides this scope's value. */
    overriddenByFile?: FormattedConfigLevel;
    centralized?: CentralizedPrMetadata & { mode: 'centralized-pr' };
};

export interface ModelListResult {
    byokConfigured: boolean;
    provider?: string;
    mainModel?: string;
    models: Array<{ modelId: string; name: string; resolvable: boolean }>;
}

const LEVEL_DEPTH: Record<FormattedConfigLevel, number> = {
    default: 0,
    global: 1,
    repository: 2,
    repository_file: 3,
    directory: 4,
    directory_file: 5,
};

function normalizePath(path: string): string {
    return path
        .trim()
        .replace(/^\.?\/+/, '')
        .replace(/\/+$/, '');
}

// Keys the API leaves out of a save on plans below Teams, still answering
// success (stripLinkedRepositoriesIfPlanNotAllowed in
// update-or-create-code-review-parameter-use-case.ts).
const PLAN_GATED_KEYS = new Set(['linkedRepositories']);

function isLeaf(node: unknown): node is FormattedConfigLeaf {
    return (
        typeof node === 'object' &&
        node !== null &&
        'level' in node &&
        'value' in node
    );
}

function readInside(value: unknown, segments: string[]): unknown {
    let cursor = value;
    for (const segment of segments) {
        if (typeof cursor !== 'object' || cursor === null) {
            return undefined;
        }
        cursor = (cursor as Record<string, unknown>)[segment];
    }
    return cursor;
}

export function readLeaf(
    configs: FormattedConfigNode | undefined,
    key: string,
): FormattedConfigLeaf | undefined {
    const segments = key.split('.');
    let cursor: unknown = configs;
    for (let index = 0; index < segments.length; index += 1) {
        if (typeof cursor !== 'object' || cursor === null) {
            return undefined;
        }
        // A key the default config lacks
        // comes back as ONE leaf holding the whole object, not one leaf per
        // field (formatLevel in get-code-review-parameter.use-case.ts only
        // recurses where the default has a node). Its fields share its level.
        if (isLeaf(cursor)) {
            const rest = segments.slice(index);
            const value = readInside(cursor.value, rest);
            if (value === undefined) {
                return undefined;
            }
            const overridden = readInside(cursor.overriddenValue, rest);
            return {
                value,
                level: cursor.level,
                ...(overridden !== undefined
                    ? {
                          overriddenValue: overridden,
                          overriddenLevel: cursor.overriddenLevel,
                      }
                    : {}),
            };
        }
        cursor = (cursor as Record<string, unknown>)[segments[index]];
    }
    return isLeaf(cursor) ? cursor : undefined;
}

function isCentralizedPr(
    value: unknown,
): value is CentralizedPrMetadata & { mode: 'centralized-pr' } {
    return (
        typeof value === 'object' &&
        value !== null &&
        (value as { mode?: unknown }).mode === 'centralized-pr'
    );
}

function requireByok(status: LLMConfigStatus): string {
    if (!status.byok?.configured || !status.byok.providerId) {
        throw new CommandError(
            'INVALID_INPUT',
            'No BYOK provider is configured for this organization, so reviews use the Kodus-managed model and there is no model to choose. Connect a provider in Settings > BYOK.',
        );
    }
    return status.byok.providerId;
}

/** Filters Kodus's rules ship without: a non-empty one is an edit. */
const RISK_RULE_FILTERS = [
    'includedFiles',
    'excludedFiles',
    'authors',
    'authorTeams',
    'excludedAuthors',
    'excludedAuthorTeams',
] as const;

/**
 * Whether an entry for a Kodus rule changes it, as the settings page decides:
 * a name or instructions that differ from Kodus's, or file or author filters
 * (Kodus's rules have none). A copy of Kodus's wording is not an edit.
 */
function changesKodusRule(base: RiskRule, entry: Partial<RiskRule>): boolean {
    return (
        (entry.name !== undefined && entry.name !== base.name) ||
        (entry.instructions !== undefined &&
            entry.instructions !== base.instructions) ||
        RISK_RULE_FILTERS.some((key) => !!entry[key]?.length)
    );
}

/**
 * A `riskCriteria` value as the settings page stores it, so the output of
 * `risk-rules --json` can be set back without freezing Kodus's wording: an
 * entry for a Kodus rule keeps only what differs from Kodus's version, and
 * is dropped when it changes nothing. `source` is output only; team rules
 * are kept as given.
 */
function storedRiskCriteria(value: unknown[], defaults: RiskRule[]) {
    const byId = new Map(defaults.map((rule) => [rule.id, rule]));
    return value.flatMap((item) => {
        const raw = item as Record<string, unknown>;
        // As the API stores it: a padded id still names the Kodus rule.
        const entry =
            typeof raw.id === 'string' ? { ...raw, id: raw.id.trim() } : raw;
        const base = byId.get(entry.id as string);
        const kept = Object.fromEntries(
            Object.entries(entry).filter(([key, field]) => {
                if (key === 'source') {
                    return false;
                }
                if (base && (key === 'name' || key === 'instructions')) {
                    return field !== base[key];
                }
                if (
                    base &&
                    (RISK_RULE_FILTERS as readonly string[]).includes(key)
                ) {
                    return !Array.isArray(field) || field.length > 0;
                }
                return true;
            }),
        );
        const unchanged =
            !!base &&
            kept.enabled === true &&
            Object.keys(kept).every((key) => key === 'id' || key === 'enabled');
        return unchanged ? [] : [kept];
    });
}

class ReviewSettingsService {
    private async context(target: { team?: string }): Promise<UserContext> {
        return userContextService.resolve('Code review settings', {
            team: target.team,
        });
    }

    async resolveRepositoryReference(target: string): Promise<string> {
        if (target !== '.') {
            return target.trim().replace(/^\/+|\/+$/g, '');
        }

        const orgRepo = (await gitService.isGitRepository())
            ? await gitService.extractOrgRepo()
            : null;
        if (!orgRepo) {
            throw new CommandError(
                'NOT_IN_GIT_REPO',
                "Could not read the repository from this directory's git remote. Pass owner/repo, a repository id, or 'global'.",
            );
        }
        return `${orgRepo.org}/${orgRepo.repo}`;
    }

    /**
     * The scope of the repository a reference names. Scopes carry only the
     * repository's short name, so the reference is resolved against the
     * team's selected repositories (which carry owner/repo) and the scope is
     * then picked by id; see matchTeamRepository for why a mismatching
     * owner is never guessed. Every scope is a repository the team reviews;
     * `isSelected: false` only means it still inherits global settings.
     */
    async findRepositoryScope(
        ctx: UserContext,
        reference: string,
        scopes: CodeReviewScope[],
    ): Promise<CodeReviewScope> {
        const wanted = reference.toLowerCase();
        const byId = scopes.find((scope) => scope.id.toLowerCase() === wanted);
        if (byId) {
            return byId;
        }

        const repository = await resolveTeamRepository(ctx, reference);
        const scope = scopes.find(
            (candidate) => candidate.id === repository.id,
        );
        if (!scope) {
            throw new CommandError(
                'INVALID_INPUT',
                `Repository '${repositoryFullName(repository)}' has no code review settings yet. Open it once in Settings > Code Review, or re-select it in Settings > Git.`,
            );
        }
        return scope;
    }

    async resolveScope(
        ctx: UserContext,
        target: SettingsTarget,
        options: { createDirectory?: boolean } = {},
    ): Promise<SettingsScope> {
        if (target.repository === 'global') {
            if (target.directory) {
                throw new CommandError(
                    'INVALID_INPUT',
                    '--directory needs a repository, not global.',
                );
            }
            return { level: 'global' };
        }

        const reference = await this.resolveRepositoryReference(
            target.repository,
        );
        const scopes = await api.config.getCodeReviewScopes(
            ctx.accessToken,
            ctx.teamId,
        );
        const repository = await this.findRepositoryScope(
            ctx,
            reference,
            scopes ?? [],
        );

        if (!target.directory) {
            return {
                level: 'repository',
                repositoryId: repository.id,
                repositoryName: repository.name,
            };
        }

        const wantedPath = normalizePath(target.directory);
        const directory = repository.directories.find((candidate) =>
            candidate.paths.some((path) => normalizePath(path) === wantedPath),
        );

        if (directory) {
            return {
                level: 'directory',
                repositoryId: repository.id,
                repositoryName: repository.name,
                directoryId: directory.id,
                directoryPath: wantedPath,
            };
        }

        if (options.createDirectory) {
            return {
                level: 'directory',
                repositoryId: repository.id,
                repositoryName: repository.name,
                directoryPath: wantedPath,
            };
        }

        const known = repository.directories.flatMap((candidate) =>
            candidate.paths.map(normalizePath),
        );
        throw new CommandError(
            'INVALID_INPUT',
            `Directory '${target.directory}' has no settings of its own in ${repository.name}. Directories with settings: ${known.join(', ') || 'none'}. Add it with 'kodus config remote set ${repository.name} <key> <value> --directory ${target.directory} --create-directory'.`,
        );
    }

    private scopeConfigs(
        parameter: FormattedCodeReviewParameter,
        scope: SettingsScope,
    ): { configs?: FormattedConfigNode; fileStatus?: string } {
        const value = parameter?.configValue ?? {};
        if (scope.level === 'global') {
            return { configs: value.configs };
        }

        const repository = value.repositories?.find(
            (candidate) => candidate.id === scope.repositoryId,
        );
        if (scope.level === 'repository') {
            return {
                configs: repository?.configs,
                fileStatus: repository?.kodusConfigFile?.status,
            };
        }

        const directory = repository?.directories?.find(
            (candidate) => candidate.id === scope.directoryId,
        );
        return {
            configs: directory?.configs,
            fileStatus: directory?.kodusConfigFile?.status,
        };
    }

    private async loadScopeConfigs(
        ctx: UserContext,
        scope: SettingsScope,
        options: { includeFileOverlay?: boolean } = {},
    ) {
        const parameter = await api.config.getFormattedCodeReviewParameter(
            ctx.accessToken,
            ctx.teamId,
            options,
        );
        return this.scopeConfigs(parameter, scope);
    }

    async show(
        target: SettingsTarget,
        options: { includeFileOverlay?: boolean } = {},
    ): Promise<SettingsShowResult> {
        const ctx = await this.context(target);
        const scope = await this.resolveScope(ctx, target);
        const { configs, fileStatus } = await this.loadScopeConfigs(
            ctx,
            scope,
            options,
        );

        const settings = REVIEW_SETTINGS.map((setting): ResolvedSetting => {
            const leaf = readLeaf(configs, setting.key);
            return {
                key: setting.key,
                section: setting.section,
                type: setting.type,
                value: leaf?.value,
                level: leaf?.level ?? 'default',
                ...(leaf?.overriddenLevel !== undefined
                    ? {
                          overriddenValue: leaf.overriddenValue,
                          overriddenLevel: leaf.overriddenLevel,
                      }
                    : {}),
            };
        });

        // Same leaf the settings page reads for the model badge.
        const modelLeaf =
            readLeaf(configs, 'byokModelId') ?? readLeaf(configs, 'byokModel');

        return {
            team: ctx.teamName,
            scope,
            model: {
                value:
                    typeof modelLeaf?.value === 'string' ? modelLeaf.value : '',
                level: modelLeaf?.level ?? 'default',
            },
            ...(fileStatus ? { kodusConfigFile: fileStatus } : {}),
            settings,
        };
    }

    private async save(
        ctx: UserContext,
        scope: SettingsScope,
        configValue: Record<string, unknown>,
        options: Pick<
            SaveCodeReviewConfigParams,
            'inheritFields' | 'expectedConfigId'
        > = {},
    ) {
        return api.config.saveCodeReviewConfig(ctx.accessToken, {
            teamId: ctx.teamId,
            configValue,
            repositoryId: scope.repositoryId,
            directoryId: scope.directoryId,
            directoryPaths:
                scope.level === 'directory' && !scope.directoryId
                    ? [scope.directoryPath as string]
                    : undefined,
            ...options,
        });
    }

    private async readApprovalPolicies(
        ctx: UserContext,
        target: SettingsTarget,
    ) {
        const scope = await this.resolveScope(ctx, target);
        const parameter = await api.config.getFormattedCodeReviewParameter(
            ctx.accessToken,
            ctx.teamId,
            {},
        );
        const { configs } = this.scopeConfigs(parameter, scope);
        const leaf = readLeaf(configs, 'approvalPolicies');
        if (
            !Array.isArray(leaf?.value) ||
            leaf.value.some(
                (policy) =>
                    !policy ||
                    typeof policy.id !== 'string' ||
                    typeof policy.name !== 'string' ||
                    typeof policy.enabled !== 'boolean',
            )
        ) {
            throw new CommandError(
                'API_REQUEST_FAILED',
                'Could not read approval policies for this scope.',
            );
        }
        const policies = leaf.value as ApprovalPolicy[];
        return {
            scope,
            policies,
            level: leaf?.level ?? 'default',
            configId: parameter?.uuid,
            leaf,
        } as const;
    }

    async listApprovalPolicies(target: SettingsTarget) {
        const ctx = await this.context(target);
        const { scope, policies, level } = await this.readApprovalPolicies(
            ctx,
            target,
        );
        return { scope, policies, level };
    }

    async setApprovalPolicyEnabled(
        target: SettingsTarget,
        policyId: string,
        enabled: boolean,
    ) {
        const ctx = await this.context(target);
        const { scope, policies, configId, leaf } =
            await this.readApprovalPolicies(ctx, target);
        const policy = policies.find((entry) => entry.id === policyId);
        if (!policy) {
            throw new CommandError(
                'INVALID_INPUT',
                `Approval policy '${policyId}' was not found at this scope.`,
            );
        }
        if (policy.enabled === enabled) {
            return { scope, policy, changed: false };
        }
        if (this.fileOverride(leaf, scope)) {
            throw new CommandError(
                'INVALID_INPUT',
                'This scope uses approval policies from kodus-config.yml. Edit the policy in that file.',
            );
        }
        if (!configId) {
            throw new CommandError(
                'API_REQUEST_FAILED',
                'The active configuration could not be verified. Reload it and try again.',
            );
        }

        const next = { ...policy, enabled };
        const saved = await this.save(
            ctx,
            scope,
            {
                approvalPolicies: policies.map((entry) =>
                    entry.id === policyId ? next : entry,
                ),
            },
            { expectedConfigId: configId },
        );
        return {
            scope,
            policy: next,
            changed: true,
            ...(isCentralizedPr(saved) && { centralized: saved }),
        };
    }

    async previewApproval(
        target: Pick<SettingsTarget, 'repository' | 'team'>,
        input: {
            prNumber: number;
            rawPolicies?: string;
            assumeClean?: boolean;
            assumeEnabled?: boolean;
        },
    ) {
        if (!Number.isSafeInteger(input.prNumber) || input.prNumber < 1) {
            throw new CommandError(
                'INVALID_INPUT',
                'Enter a positive PR number.',
            );
        }
        const policies =
            input.rawPolicies === undefined
                ? undefined
                : (parseReviewSettingValue(
                      resolveReviewSetting('approvalPolicies'),
                      input.rawPolicies,
                  ) as unknown[]);
        const ctx = await this.context(target);
        const scope = await this.resolveScope(ctx, target);
        if (!scope.repositoryId) {
            throw new CommandError(
                'INVALID_INPUT',
                'Approval preview needs a repository.',
            );
        }
        return api.config.previewPrApproval(ctx.accessToken, {
            teamId: ctx.teamId,
            repositoryId: scope.repositoryId,
            prNumber: input.prNumber,
            policies,
            assumeClean: input.assumeClean,
            assumeEnabled: input.assumeEnabled,
        });
    }

    /** Kodus's risk rules, or null from an API older than them (404). */
    private async defaultRiskRules(
        ctx: UserContext,
    ): Promise<DefaultRiskRules | null> {
        return api.config
            .getDefaultRiskCriteria(ctx.accessToken)
            .catch((error: unknown) => {
                if (error instanceof ApiError && error.statusCode === 404) {
                    return null;
                }
                throw error;
            });
    }

    /**
     * The risk rules a review applies at this scope: Kodus's rules with the
     * scope's changes applied by id, then the team's own rules. `active` is
     * whether risk assessment runs here at all.
     */
    async riskRules(target: SettingsTarget): Promise<{
        active: boolean;
        rules: Array<RiskRule & { source: 'kodus' | 'edited' | 'team' }>;
    }> {
        const ctx = await this.context(target);
        const scope = await this.resolveScope(ctx, target);
        const [defaultRules, { configs }] = await Promise.all([
            this.defaultRiskRules(ctx),
            this.loadScopeConfigs(ctx, scope),
        ]);
        if (!defaultRules) {
            throw new CommandError(
                'API_REQUEST_FAILED',
                'Risk rules need a newer Kodus API.',
            );
        }
        const { criteria: defaults, retiredIds } = defaultRules;
        const stored = readLeaf(configs, 'riskCriteria')?.value;
        if (!Array.isArray(stored)) {
            throw new CommandError(
                'API_REQUEST_FAILED',
                'Could not read risk rules for this scope.',
            );
        }
        const rules = stored as Array<Partial<RiskRule> & { id: string }>;
        const byId = new Map(rules.map((rule) => [rule.id, rule]));
        const defaultIds = new Set(defaults.map((rule) => rule.id));
        const retiredIdSet = new Set(retiredIds);
        return {
            active: readLeaf(configs, 'riskAssessmentActive')?.value === true,
            rules: [
                ...defaults.map((base) => {
                    const override = byId.get(base.id);
                    const changes = Object.fromEntries(
                        Object.entries(override ?? {}).filter(
                            ([, value]) => value !== undefined,
                        ),
                    );
                    return {
                        ...base,
                        ...changes,
                        source:
                            override && changesKodusRule(base, override)
                                ? ('edited' as const)
                                : ('kodus' as const),
                    };
                }),
                // As the assessment resolves them: an override of a retired
                // rule, or one without a name that matches no Kodus rule, is
                // dropped.
                ...rules
                    .filter(
                        (rule): rule is RiskRule =>
                            !defaultIds.has(rule.id) &&
                            !retiredIdSet.has(rule.id) &&
                            !!rule.name &&
                            !!rule.instructions,
                    )
                    .map((rule) => ({ ...rule, source: 'team' as const })),
            ],
        };
    }

    async previewRisk(
        target: SettingsTarget,
        prNumber: number,
        rawCriteria?: string,
    ) {
        if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
            throw new CommandError(
                'INVALID_INPUT',
                'Enter a positive PR number.',
            );
        }
        if (target.repository === 'global') {
            throw new CommandError(
                'INVALID_INPUT',
                'Risk preview needs a repository.',
            );
        }
        const criteriaOverride =
            rawCriteria === undefined
                ? undefined
                : parseReviewSettingValue(
                      resolveReviewSetting('riskCriteria'),
                      rawCriteria,
                  );
        const ctx = await this.context(target);
        const scope = await this.resolveScope(ctx, target);
        const criteria =
            criteriaOverride ??
            readLeaf(
                (await this.loadScopeConfigs(ctx, scope)).configs,
                'riskCriteria',
            )?.value;
        if (!Array.isArray(criteria)) {
            throw new CommandError(
                'API_REQUEST_FAILED',
                'Could not read risk criteria for this scope. Pass --criteria to preview an explicit list.',
            );
        }
        return api.config.previewPrRisk(ctx.accessToken, {
            teamId: ctx.teamId,
            repositoryId: scope.repositoryId!,
            prNumber,
            criteria,
        });
    }

    private fileOverride(
        leaf: FormattedConfigLeaf | undefined,
        scope: SettingsScope,
    ): FormattedConfigLevel | undefined {
        if (
            leaf &&
            (leaf.level === 'repository_file' ||
                leaf.level === 'directory_file') &&
            LEVEL_DEPTH[leaf.level] > LEVEL_DEPTH[scope.level]
        ) {
            return leaf.level;
        }
        return undefined;
    }

    async set(
        target: SettingsTarget & { createDirectory?: boolean },
        key: string,
        rawValue: string,
    ): Promise<SettingsMutationResult> {
        const setting = resolveReviewSetting(key);
        const parsed = parseReviewSettingValue(setting, rawValue);
        const ctx = await this.context(target);
        const scope = await this.resolveScope(ctx, target, {
            createDirectory: target.createDirectory,
        });
        // An API without Kodus's rules has none to compare against.
        const value =
            setting.key === 'riskCriteria'
                ? storedRiskCriteria(
                      parsed as unknown[],
                      (await this.defaultRiskRules(ctx))?.criteria ?? [],
                  )
                : parsed;

        const { configs } =
            scope.level === 'directory' && !scope.directoryId
                ? { configs: undefined }
                : await this.loadScopeConfigs(ctx, scope);
        const overriddenByFile = this.fileOverride(
            readLeaf(configs, setting.key),
            scope,
        );

        const result = await this.save(
            ctx,
            scope,
            buildConfigDelta(setting.key, value),
        );

        if (!isCentralizedPr(result) && PLAN_GATED_KEYS.has(setting.key)) {
            // A directory this command created has no id yet: look it up again.
            const savedScope =
                scope.level === 'directory' && !scope.directoryId
                    ? await this.resolveScope(ctx, target)
                    : scope;
            // What was saved, not what kodus-config.yml shows on top of it.
            const after = await this.loadScopeConfigs(ctx, savedScope, {
                includeFileOverlay: false,
            });
            const stored = readLeaf(after.configs, setting.key);
            if (JSON.stringify(stored?.value) !== JSON.stringify(value)) {
                throw new CommandError(
                    'API_REQUEST_FAILED',
                    `'${setting.key}' runs on the Teams and Enterprise plans and during the trial. This organization's plan left it out, so nothing was saved.`,
                );
            }
        }

        return {
            team: ctx.teamName,
            scope,
            key: setting.key,
            value,
            ...(overriddenByFile ? { overriddenByFile } : {}),
            ...(isCentralizedPr(result) ? { centralized: result } : {}),
        };
    }

    /**
     * Restore inheritance with explicit API metadata for risk and approval
     * settings, or by saving the parent value for older settings.
     */
    async unset(
        target: SettingsTarget,
        key: string,
    ): Promise<SettingsMutationResult & { changed: boolean }> {
        const setting = resolveReviewSetting(key);
        const ctx = await this.context(target);
        const scope = await this.resolveScope(ctx, target);
        // The saved value: with the file overlay a key kodus-config.yml also
        // sets reads as 'repository_file' and the override here looks absent.
        const { configs } = await this.loadScopeConfigs(ctx, scope, {
            includeFileOverlay: false,
        });
        const leaf = readLeaf(configs, setting.key);

        if (!leaf || leaf.level !== scope.level) {
            return {
                team: ctx.teamName,
                scope,
                key: setting.key,
                value: leaf?.value,
                changed: false,
            };
        }

        if (setting.inheritField && scope.level === 'global') {
            throw new CommandError(
                'INVALID_INPUT',
                `'${setting.key}' supports inheritance at repository and directory scope. Set the global value explicitly instead.`,
            );
        }
        if (!setting.inheritField && leaf.overriddenValue === undefined) {
            throw new CommandError(
                'INVALID_INPUT',
                `'${setting.key}' has no inherited value to go back to. Set it explicitly instead.`,
            );
        }

        const result = await this.save(
            ctx,
            scope,
            setting.inheritField
                ? {}
                : buildConfigDelta(setting.key, leaf.overriddenValue),
            setting.inheritField ? { inheritFields: [setting.key] } : undefined,
        );

        // Same check as set: on a plan below Teams the API answers success
        // and keeps the override of a plan-gated key.
        if (!isCentralizedPr(result) && PLAN_GATED_KEYS.has(setting.key)) {
            const after = await this.loadScopeConfigs(ctx, scope, {
                includeFileOverlay: false,
            });
            const stored = readLeaf(after.configs, setting.key);
            if (
                stored?.level === scope.level &&
                JSON.stringify(stored.value) === JSON.stringify(leaf.value)
            ) {
                throw new CommandError(
                    'API_REQUEST_FAILED',
                    `'${setting.key}' runs on the Teams and Enterprise plans and during the trial. This organization's plan left the change out, so the override is still in place.`,
                );
            }
        }

        return {
            team: ctx.teamName,
            scope,
            key: setting.key,
            value: leaf.overriddenValue,
            changed: true,
            ...(isCentralizedPr(result) ? { centralized: result } : {}),
        };
    }

    async listModels(): Promise<ModelListResult> {
        const accessToken = await userContextService.requireUserToken(
            'Review model selection',
        );
        const status = await api.config.getLLMConfigStatus(accessToken);

        if (!status.byok?.configured) {
            return { byokConfigured: false, models: [] };
        }

        return {
            byokConfigured: true,
            provider: status.byok.providerId,
            mainModel: status.byok.model,
            models: (status.models ?? []).map((model) => ({
                modelId: model.modelId,
                name: model.model ?? model.modelId,
                resolvable: model.resolvable,
            })),
        };
    }

    /**
     * Pins the review model for one scope, as the model selector on the
     * General page does: it writes `byokModelId`, and an empty id inherits.
     */
    async setModel(
        target: SettingsTarget & { force?: boolean },
        modelId: string,
    ): Promise<SettingsMutationResult> {
        const ctx = await this.context(target);
        const status = await api.config.getLLMConfigStatus(ctx.accessToken);
        requireByok(status);

        const typed = modelId.trim();
        const models = status.models ?? [];
        // Reviews resolve byokModelId by id (resolveModelSlot), so a provider
        // model name the user typed is saved as the id of the model it names.
        const match =
            models.find((model) => model.modelId === typed) ??
            models.find((model) => model.model === typed);
        const trimmed = match?.modelId ?? typed;
        const known = typed === '' || models.length === 0 || !!match;
        if (!known && !target.force) {
            throw new CommandError(
                'INVALID_INPUT',
                `Model '${trimmed}' is not among the models configured for this organization (${models.map((model) => model.modelId).join(', ')}). Pass --force to save it anyway.`,
            );
        }

        const scope = await this.resolveScope(ctx, target);
        const result = await this.save(ctx, scope, { byokModelId: trimmed });

        return {
            team: ctx.teamName,
            scope,
            key: 'byokModelId',
            value: trimmed,
            ...(isCentralizedPr(result) ? { centralized: result } : {}),
        };
    }

    async testModel(modelId: string): Promise<TestByokModelResult> {
        const accessToken =
            await userContextService.requireUserToken('Review model test');
        const status = await api.config.getLLMConfigStatus(accessToken);
        const provider = requireByok(status);
        const trimmed = modelId.trim();
        if (!trimmed) {
            throw new CommandError('INVALID_INPUT', 'Pass a model id to test.');
        }

        // The selector tests the provider's model name for a configured id.
        const providerModel =
            status.models?.find((model) => model.modelId === trimmed)?.model ??
            trimmed;

        return api.config.testByokModel(accessToken, {
            provider,
            model: providerModel.trim(),
        });
    }
}

export { ReviewSettingsService };
export const reviewSettingsService = new ReviewSettingsService();
