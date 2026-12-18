import { cliInstallProblem } from './cli-install';
import type { FindingDismissalConfig } from './finding-dismissal';
import type { RiskCriterion, RiskReviewRouting } from './risk-assessment';
import type { NamedApprovalPolicy } from './approval-policies';
import {
    cliBinaryExposureProblem,
    cliPrefixExposureProblem,
} from './cli-env-guard';
import type {
    ContextLayer,
    ContextPack,
} from '@libs/ai-engine/infrastructure/adapters/services/context/context-pack';
import type { NormalizedModel } from '@libs/llm/byok-config';
import { IPullRequestMessages } from '@libs/code-review/domain/pullRequestMessages/interfaces/pullRequestMessages.interface';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { ImplementationStatus } from '@libs/platformData/domain/pullRequests/enums/implementationStatus.enum';
import { PriorityStatus } from '@libs/platformData/domain/pullRequests/enums/priorityStatus.enum';
import { ISuggestionByPR } from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import { DeepPartial } from 'typeorm';
import z from 'zod';

import type { ContextAugmentationsMap } from '@libs/ai-engine/infrastructure/adapters/services/context/interfaces/code-review-context-pack.interface';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import type { GitlabRange } from '@libs/common/utils/gitlab-line-range';

import { CreateSandboxParams } from '@libs/sandbox/domain/contracts/sandbox.provider';
import {
    CrossFileContextSnippet,
    RemoteCommands,
} from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';
import {
    BehaviourForExistingDescription,
    BehaviourForNewCommits,
    ClusteringType,
    CodeReviewVersion,
    GroupingModeSuggestions,
    LimitationType,
    ReviewCadenceState,
    ReviewCadenceType,
    ReviewModeConfig,
    ReviewModeResponse,
    SuggestionType,
} from '@libs/core/domain/enums/code-review.enum';
import type { TraceContextDecision } from '@libs/cli-review/domain/types/trace-context.types';
import { IKodyRule } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { KodyKnowledgeApprovalConfig } from '@libs/common/utils/kody-rules/knowledge-approval';
import { OrganizationAndTeamData } from './organizationAndTeamData';
import { ConfigLevel } from './pullRequestMessages.type';

export {
    BehaviourForExistingDescription,
    BehaviourForNewCommits,
    ClusteringType,
    CodeReviewVersion,
    GroupingModeSuggestions,
    LimitationType,
    ReviewCadenceState,
    ReviewCadenceType,
    ReviewModeConfig,
    ReviewModeResponse,
    SuggestionType,
};

export interface IFinalAnalysisResult {
    validSuggestionsToAnalyze: Partial<CodeSuggestion>[];
    discardedSuggestionsBySafeGuard: Partial<CodeSuggestion>[];
    reviewMode?: ReviewModeResponse;
    codeReviewModelUsed?: {
        generateSuggestions?: string;
        safeguard?: string;
    };
}

export interface ISafeguardResponse {
    suggestions: CodeSuggestion[];
    codeReviewModelUsed?: {
        generateSuggestions?: string;
        safeguard?: string;
    };
}

export type Repository = {
    platform: 'github' | 'gitlab' | 'bitbucket' | 'azure-devops' | 'forgejo';
    id: string;
    name: string;
    fullName?: string;
    language: string;
    defaultBranch: string;
};

export type AnalysisContext<TPullRequest = any> = {
    workflowJobId?: string; // ID of the workflow job (for pausing/resuming)
    pullRequest: TPullRequest;
    repository?: Partial<Repository>;
    organizationAndTeamData: OrganizationAndTeamData;
    codeReviewConfig?: CodeReviewConfig;
    platformType: string;
    action?: string;
    baseDir?: string;
    correlationId?: string;
    reviewModeResponse?: ReviewModeResponse;
    fileChangeContext?: FileChangeContext;
    validCrossFileSuggestions?: CodeSuggestion[];
    /** External file content and metadata loaded by PromptContextLoader. */
    externalPromptContext?: any;
    /** Set of layers ready for ContextPack composition (files, instructions). */
    externalPromptLayers?: ContextLayer[];
    /** Shared ContextPack with instructions and external layers for analysis stages. */
    sharedContextPack?: ContextPack;
    /** Overrides resolved per file, used in context preparation by file. */
    filePromptOverrides?: Record<string, CodeReviewConfig['v2PromptOverrides']>;
    /** Active overrides for current execution (e.g. file-specific overrides). Takes precedence over the Pack. */
    activeOverrides?: CodeReviewConfig['v2PromptOverrides'];
    /** Dynamically generated augmentations for current file. */
    fileAugmentations?: ContextAugmentationsMap;
    /** Dynamically generated augmentations during pipeline, mapped by filename. */
    augmentationsByFile?: Record<string, ContextAugmentationsMap>;
    /** Cross-file context snippets relevant to the current file under review. */
    crossFileSnippets?: CrossFileContextSnippet[];
    /** Decisions recorded by Kodus Trace, scoped to the files in this diff. */
    traceDecisions?: TraceContextDecision[];
    /** Documentation context grouped by file path, built in previous pipeline stages. */
    documentationByFile?: Record<string, DocumentationContextItem[]>;
    /** Documentation context scoped to the current file under analysis. */
    documentationContext?: DocumentationContextItem[];
    /** Remote commands for safeguard agent verification (from E2B sandbox) */
    remoteCommands?: RemoteCommands;
    /** Parameters used to create the sandbox — kept for renewal if it expires */
    getFreshCloneParams?: () => Promise<CreateSandboxParams>;
    /** Graph JSON from kodus-graph parse (nodes + edges) for content formatting */
    callGraphJson?: { nodes: any[]; edges: any[] };
};

export type DocumentationContextItem = {
    query: string;
    title: string;
    url: string;
    snippet: string;
    source: string;
};

export type AIAnalysisResult = {
    codeSuggestions: Partial<CodeSuggestion>[];
    codeReviewModelUsed?: {
        generateSuggestions?: string;
        safeguard?: string;
    };
};

export type AIAnalysisResultPrLevel = {
    codeSuggestions: ISuggestionByPR[];
};

/** The enrichment's answer on a suggestion's fix (enrich-content.ts). */
export const FIX_STATUSES = [
    'local',
    'needs-wider-change',
    'insufficient-context',
    'no-code-fix',
] as const;
export type FixStatus = (typeof FIX_STATUSES)[number];

/** Set by the publish gate when it wipes a `local` fix it found unusable;
 *  never offered to the model. */
export const REJECTED_FIX_STATUS = 'rejected-fix';

/** What a stored suggestion may carry: the model's answers plus the gate's. */
export const STORED_FIX_STATUSES = [
    ...FIX_STATUSES,
    REJECTED_FIX_STATUS,
] as const;
export type StoredFixStatus = (typeof STORED_FIX_STATUSES)[number];

export type CodeSuggestion = {
    id?: string;
    relevantFile: string;
    language: string;
    suggestionContent: string;
    existingCode?: string;
    improvedCode: string;
    oneSentenceSummary?: string;
    /** The enrichment's answer on the fix; anything but `local` leaves `improvedCode` empty on purpose. */
    fixStatus?: StoredFixStatus;
    /** The finder's whole explanation, labels stripped; `suggestionContent` is the short body shown to people. */
    fullExplanation?: string;
    relevantLinesStart?: number;
    relevantLinesEnd?: number;
    label: string;
    llmPrompt?: string;
    severity?: string;
    crossFileEvidence?: boolean;
    rankScore?: number;
    priorityStatus?: PriorityStatus;
    deliveryStatus?: DeliveryStatus;
    implementationStatus?: ImplementationStatus;
    brokenKodyRulesIds?: string[];
    /** Earlier Kody suggestion on this PR that this one revises (#2039/#2020). */
    revisesSuggestionId?: string;
    /** The review execution that produced it; absent before #2412. */
    executionId?: string;
    clusteringInformation?: {
        type?: ClusteringType;
        relatedSuggestionsIds?: string[];
        parentSuggestionId?: string;
        problemDescription?: string;
        actionStatement?: string;
    };
    comment?: {
        id: number;
        pullRequestReviewId: number;
    };
    type?: SuggestionType;
    createdAt?: string;
    updatedAt?: string;
    action?: string;

    /**
     * The finding is about the whole file, not a line inside the diff: it comes
     * from a Kody Rule that declared it needs context beyond the hunk, and its
     * cited lines fall outside every changed hunk (issue #1826). Delivered as a
     * PR-level comment citing `file:line` instead of an inline one, which is
     * where a rule like "this function is too long" has always died silently.
     */
    fileAnchored?: boolean;
    /**
     * Where a finding came from, when it was not the model. Present on
     * findings a deterministic analyzer or the customer's CI produced, so a
     * published comment can name its source and rule instead of implying Kody
     * reasoned its way there.
     */
    evidence?: {
        /** e.g. "kodus-analyzer", or "ci:semgrep". */
        source: string;
        ruleId?: string;
        ruleUrl?: string;
        /** Severity as the producing tool reported it, before normalization. */
        analyzerSeverity?: string;
    };
    /**
     * Other `file:lineStart-lineEnd` locations where the same Kody Rule was
     * violated, for a finding dedupKodyRulesByRuleUuid merged into its most
     * detailed representative (issue #2015). The comment keeps the
     * representative's anchor and names every other location in its body.
     * Deliberately NOT baked into suggestionContent at merge time: the content
     * formatter rewrites that field afterwards and folds or drops an appended
     * list, so executeStage renders it after the formatter runs.
     */
    kodyRuleOtherLocations?: string[];
    /**
     * The claim of a Kody Rule finding that named a file and no line, as the
     * repeat check saw it, before the formatter, the file citation and the
     * rule link rewrite the text (#2420). It is posted PR-level, and the next
     * round's repeat check compares against this, not the posted comment.
     */
    repeatClaim?: string;
    /**
     * Every `{file, claim}` folded into this finding when a rule's line-less
     * findings on several files merge into one PR-level comment (#2420). The
     * comment keeps one file; the repeat check of the next round needs the
     * others to recognize their reposts.
     */
    repeatClaims?: Array<{ file: string; claim: string }>;
    /** Merged finding locations, rendered after the content formatter. */
    alsoFoundIn?: string[];
    /** The custom agent that produced the finding (#2172); drives its tag. */
    customAgent?: {
        id: string;
        name: string;
        color?: string;
    };
    /**
     * Id of the PR-level suggestion that delivered this finding, for an agent
     * set to `single-comment`: the finding has no comment of its own (#2964).
     */
    singleCommentId?: string;
    /** `convention` findings apply a guide and go through the convention check. */
    kind?: 'bug' | 'convention';
    /** The guide passage a convention finding applies, checked on the base branch. */
    source?: {
        file: string;
        section?: string;
        quote: string;
    };
    /**
     * Why a finding the review kept was not posted, when `priorityStatus`
     * alone does not say: one past its custom agent's `maxComments` (#2172).
     */
    notSentReason?:
        | 'custom-agent-max-comments'
        | 'custom-agent-single-comment-not-sent';
    /**
     * Why the check set a finding aside: the verifier's rationale, or what
     * the quote gate could not find. Only on discarded findings.
     */
    discardReason?: string;

    isCommittable?: boolean;
    validatedData?: {
        code: string;
        diff: string;
        lineStart: number;
        lineEnd: number;
    };
};

export type FileChange = {
    content: any;
    sha: string;
    filename: string;
    status:
        | 'added'
        | 'removed'
        | 'modified'
        | 'renamed'
        | 'copied'
        | 'changed'
        | 'unchanged';
    additions: number;
    deletions: number;
    changes: number;
    blob_url: string;
    raw_url: string;
    contents_url: string;
    patch?: string | undefined;
    previous_filename?: string | undefined;
    fileContent?: string;
    reviewMode?: ReviewModeResponse;
    codeReviewModelUsed?: {
        generateSuggestions?: string;
        safeguard?: string;
    };
    patchWithLinesStr?: string;
    astFormattedContent?: string;
};

export type FileChangeContext = {
    file: FileChange;
    relevantContent?: string | null;
    patchWithLinesStr?: string;
    hasRelevantContent?: boolean;
};

export type Comment = {
    path: string;
    position?: number | undefined;
    body: any;
    line?: number | undefined;
    side?: string | undefined;
    start_line?: number | undefined;
    start_side?: string | undefined;
    suggestion?: CodeSuggestion;
    /**
     * GitLab only: where the ends of `start_line`..`line` sit in the diff, so
     * the note highlights the range. Used only while `start_line` and `line`
     * still match it (a retry that collapses the range drops it).
     */
    gitlabRange?: GitlabRange;
};

export type CommentResult = {
    comment: Comment;
    deliveryStatus: string;
    codeReviewFeedbackData?: {
        commentId: number;
        pullRequestReviewId: number;
        suggestionId: string;
    };
};

export type FallbackSuggestionsBySeverity = {
    critical: Partial<CodeSuggestion>[];
    high: Partial<CodeSuggestion>[];
    medium: Partial<CodeSuggestion>[];
    low: Partial<CodeSuggestion>[];
};

export type ReviewComment = {
    id: number;
    pullRequestReviewId: string;
    body: string;
    createdAt: string;
    updatedAt: string;
};

export const reviewOptionsSchema = z.object({
    bug: z.boolean(),
    performance: z.boolean(),
    security: z.boolean(),
    cross_file: z.boolean().optional(), // Legacy — no longer shown in UI but kept for backward compat
    business_logic: z.boolean().optional(),
});

/**
 * Custom review agents (#2172): team-defined reviewers that run next to the
 * generalist with their own instructions, scope, tools and presentation.
 * Limits are enforced on save (DTO) and again when the config is resolved.
 */
export const CUSTOM_AGENT_LIMITS = {
    /** CLI tools per agent. */
    maxCliTools: 3,
    /** Skills linked per target (main review or one agent). */
    maxSkills: 20,
    /** Docs linked per target (main review or one agent). */
    maxDocs: 10,
    /** Spec patterns linked per agent. */
    maxSpecs: 10,
    /** Token budget for the docs a target loads whole. */
    maxDocTokens: 20000,
    maxInstructionsLength: 8000,
    maxWritingLength: 2000,
    /** UTF-8 bytes of ast-grep rule YAML (inline or a rule file); anything
     *  larger is not a rule file, and the tool refuses to run it. */
    maxAstGrepRuleBytes: 64_000,
    /** Pull-request conditions per agent, values per condition, and the
     *  length of one value. */
    maxPrConditions: 10,
    maxPrConditionValues: 20,
    maxPrConditionValueLength: 200,
} as const;

/** UTF-8 size of a string, the same in Node and the browser. */
export function utf8ByteLength(value: string): number {
    return new TextEncoder().encode(value).length;
}

/**
 * `tools.astGrepConfig` holds either the rule YAML itself or the repository
 * path of a rule file. A single line naming a `.yml`/`.yaml` file is a path,
 * read from the pull request's TARGET branch so a PR cannot rewrite the rules
 * it is judged by; anything else is inline YAML. Returns the path, if any.
 */
export function astGrepRulesPath(
    value: string | undefined,
): string | undefined {
    const trimmed = value?.trim();
    if (!trimmed || /\s/.test(trimmed)) return undefined;
    return /^[^:#'"{}[\]]+\.ya?ml$/i.test(trimmed) ? trimmed : undefined;
}

/**
 * A CLI install command must pin every package it installs (`pkg@1.2.3`,
 * `pkg==1.2.3`, or a sha256 digest): an unpinned install would let a moving
 * registry tag decide what runs next to the team's secrets. The full rule is
 * `checkCliInstallCommand` in `./cli-install`.
 */

/** Environment variable name a CLI secret is exposed under. */
export const CLI_SECRET_ENV_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

/** `KnowledgeItem.linkedTo` entry that links a skill or doc to the generalist. */
export const KNOWLEDGE_MAIN_REVIEW_TARGET = 'main-review' as const;

export const cliToolSecretSchema = z.object({
    env: z.string().regex(CLI_SECRET_ENV_PATTERN),
    /** Encrypted at rest; decrypted only into the CLI process env. */
    ciphertext: z.string().min(1),
});

export const cliToolConfigSchema = z
    .object({
        name: z.string().min(1),
        install: z
            .string()
            .min(1)
            .superRefine((install, ctx) => {
                const problem = cliInstallProblem(install);
                if (problem) ctx.addIssue({ code: 'custom', message: problem });
            }),
        binary: z.string().min(1),
        /** argv must start with one of these (no shell is involved). */
        allowedPrefixes: z.array(z.string().min(1)).min(1),
        /** Markdown the agent reads to learn how to call the CLI. */
        usage: z.string(),
        /** True when the CLI executes project code (tests, builds): no secrets then. */
        runsProjectCode: z.boolean(),
        secrets: z.array(cliToolSecretSchema).optional(),
        /** Hosts the CLI may reach; everything else is blocked. */
        allowedDomains: z.array(z.string().min(1)),
        timeoutSec: z.number().int().positive().optional(),
    })
    .superRefine((cli, ctx) => {
        // With secrets, nothing configured may print the env or a stored token.
        if (!cli.secrets?.length) return;
        const binary = cliBinaryExposureProblem(cli.binary);
        if (binary) {
            ctx.addIssue({ code: 'custom', path: ['binary'], message: binary });
        }
        cli.allowedPrefixes.forEach((prefix, index) => {
            const problem = cliPrefixExposureProblem(prefix);
            if (problem) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['allowedPrefixes', index],
                    message: problem,
                });
            }
        });
    });

/** In `tools.mcp[].tools`: every read-only tool the plugin offers, now or later. */
export const MCP_ALL_READ_TOOLS = '*';

export const customAgentMcpToolsSchema = z.object({
    integrationId: z.string().min(1),
    tools: z.array(z.string().min(1)),
});

export const customAgentPresentationSchema = z.object({
    tag: z.object({ color: z.string().min(1) }),
    format: z.enum(['inline', 'single-comment']),
    minSeverity: z.enum(SeverityLevel).optional(),
    maxComments: z.number().int().positive().optional(),
    suggestedFix: z.enum(['when-confident', 'never']),
    writing: z.string().max(CUSTOM_AGENT_LIMITS.maxWritingLength).optional(),
});

/**
 * Which pull requests a custom agent starts on, read from the PR's metadata
 * (#2974). Text fields match when they contain (or start with) one of the
 * values, case-insensitively; `label` matches when the PR carries one of the
 * values. `title-or-description` matches either field.
 */
export const CUSTOM_AGENT_PR_CONDITION_FIELDS = [
    'title',
    'description',
    'title-or-description',
    'branch',
    'label',
] as const;

export const CUSTOM_AGENT_PR_CONDITION_OPERATORS = [
    'contains',
    'starts-with',
    'is-one-of',
] as const;

export const customAgentPrConditionSchema = z
    .object({
        field: z.enum(CUSTOM_AGENT_PR_CONDITION_FIELDS),
        operator: z.enum(CUSTOM_AGENT_PR_CONDITION_OPERATORS),
        values: z
            .array(
                z
                    .string()
                    .max(CUSTOM_AGENT_LIMITS.maxPrConditionValueLength)
                    .refine((value) => value.trim().length > 0, {
                        message: 'A condition value cannot be blank',
                    }),
            )
            .min(1)
            .max(CUSTOM_AGENT_LIMITS.maxPrConditionValues),
    })
    // Unknown keys are refused, not carried: the DTO stores what it checks.
    .strict()
    .superRefine((condition, ctx) => {
        const problem = customAgentPrConditionProblem(condition);
        if (problem) {
            ctx.addIssue({
                code: 'custom',
                path: ['operator'],
                message: problem,
            });
        }
    });

/** Why a field/operator pair is invalid, or undefined when it is valid. */
export function customAgentPrConditionProblem(condition: {
    field: string;
    operator: string;
}): string | undefined {
    if (condition.field === 'label') {
        return condition.operator === 'is-one-of'
            ? undefined
            : 'A label condition uses "is-one-of"';
    }
    return condition.operator === 'is-one-of'
        ? `A ${condition.field} condition uses "contains" or "starts-with"`
        : undefined;
}

export type CustomAgentPrCondition = z.infer<
    typeof customAgentPrConditionSchema
>;

/** Why an agent with both `runWhen: 'risk-found'` and conditions is refused. */
export const CUSTOM_AGENT_RUN_MODE_CONFLICT =
    'An agent runs on pull requests that meet its conditions or when risk is found, not both. Remove the conditions or set runWhen to "always".';

export const customAgentConfigSchema = z
    .object({
        id: z.string().min(1),
        name: z.string().min(1),
        enabled: z.boolean(),
        /** Explicit commands bypass this automatic execution condition. */
        runWhen: z.enum(['always', 'risk-found']).optional(),
        /** Pull-request metadata the agent requires (#2974): every condition
         *  must match, on top of the file scope and `runWhen`. Explicit commands
         *  bypass it too. */
        prConditions: z
            .array(customAgentPrConditionSchema)
            .max(CUSTOM_AGENT_LIMITS.maxPrConditions)
            .optional(),
        instructions: z.string().max(CUSTOM_AGENT_LIMITS.maxInstructionsLength),
        /** Globs over the changed files; the agent runs only when one matches. */
        scope: z.object({
            include: z.array(z.string()).optional(),
            exclude: z.array(z.string()).optional(),
        }),
        tools: z.object({
            /** ast-grep rule YAML the agent may run, or the repository path of a
             *  rule file read from the target branch (see `astGrepRulesPath`). */
            astGrepConfig: z
                .string()
                .refine(
                    (value) =>
                        utf8ByteLength(value) <=
                        CUSTOM_AGENT_LIMITS.maxAstGrepRuleBytes,
                    {
                        message: `ast-grep rules allow at most ${CUSTOM_AGENT_LIMITS.maxAstGrepRuleBytes} bytes`,
                    },
                )
                .optional(),
            mcp: z.array(customAgentMcpToolsSchema).optional(),
            cli: z
                .array(cliToolConfigSchema)
                .max(CUSTOM_AGENT_LIMITS.maxCliTools)
                .superRefine((clis, ctx) => {
                    const duplicate = firstDuplicate(clis.map((c) => c.name));
                    if (duplicate !== undefined) {
                        ctx.addIssue({
                            code: 'custom',
                            message: `CLI name "${duplicate}" is used twice`,
                        });
                    }
                })
                .optional(),
        }),
        /** BYOK model id overriding the `customAgent` task. */
        models: z
            .object({
                run: z.string().optional(),
            })
            .optional(),
        presentation: customAgentPresentationSchema,
    })
    .superRefine((agent, ctx) => {
        // One run mode of three (#2974): conditions and risk don't combine.
        if (agent.runWhen === 'risk-found' && agent.prConditions?.length) {
            ctx.addIssue({
                code: 'custom',
                path: ['runWhen'],
                message: CUSTOM_AGENT_RUN_MODE_CONFLICT,
            });
        }
    });

/** The agent's name as a command and run-name token: `Data Contracts` → `data-contracts`. */
export function customAgentSlug(name: string): string {
    const slug = (name || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return slug || 'agent';
}

/**
 * The first two agents whose names give the same slug. `@kody -v <slug>`,
 * run names and usage attribution all name an agent by its slug, so two
 * agents sharing one cannot be told apart.
 */
export function customAgentSlugClash(
    agents: readonly { name?: string }[],
): { slug: string; names: [string, string] } | undefined {
    const firstBySlug = new Map<string, string>();
    for (const agent of agents ?? []) {
        // A malformed name is left to the field's own validation.
        if (agent?.name != null && typeof agent.name !== 'string') continue;
        const name = agent?.name ?? '';
        const slug = customAgentSlug(name);
        const earlier = firstBySlug.get(slug);
        if (earlier !== undefined) {
            return { slug, names: [earlier, name] };
        }
        firstBySlug.set(slug, name);
    }
    return undefined;
}

/** The save error for a slug clash, or undefined when every slug is unique. */
export function customAgentSlugClashMessage(
    agents: readonly { name?: string }[],
): string | undefined {
    const clash = customAgentSlugClash(agents);
    return clash
        ? `agents "${clash.names[0]}" and "${clash.names[1]}" share the command name "${clash.slug}"; rename one`
        : undefined;
}

/** The agents of one config level: ids are unique, since findings, links,
 *  secrets and model overrides all name an agent by its id; slugs are
 *  unique, since `@kody -v` and run names name an agent by its slug. */
export const customAgentsSchema = z
    .array(customAgentConfigSchema)
    .superRefine((agents, ctx) => {
        const duplicate = firstDuplicate(agents.map((a) => a.id));
        if (duplicate !== undefined) {
            ctx.addIssue({
                code: 'custom',
                message: `agent id "${duplicate}" is used twice`,
            });
        }
        const slugClash = customAgentSlugClashMessage(agents);
        if (slugClash) {
            ctx.addIssue({ code: 'custom', message: slugClash });
        }
    });

/**
 * `owner/repo` (GitLab subgroups and Azure projects add segments) of the
 * repository a skill or doc lives in, when it is not the reviewed one. No
 * `:`, which separates it from the path in a qualified path.
 */
export const KNOWLEDGE_REPOSITORY_PATTERN =
    // Control, format and default-ignorable characters by class (C0, C1,
    // bidi overrides, zero-width, tag characters, variation selectors), so
    // an invisible one cannot disguise `owner/repo:path`.
    /^(?![-\s])(?!.*\s$)[^:\\/\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]+(?:\/[^:\\/\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]+)+$/u;

/** A branch or tag name a skill or doc of another repository is read at. */
export const KNOWLEDGE_REF_PATTERN = /^(?!-)[A-Za-z0-9._\-/@+]{1,200}$/;

export const knowledgeItemSchema = z.object({
    /** Path in its repository. In the reviewed repository it is read from
     *  the PR's target branch; in another one, at `ref` or that
     *  repository's default branch. Never at a ref the PR controls.
     *  A `spec` is the exception: its path is a pattern of the reviewed
     *  repository (`openspec/changes/**`), and nothing under it is loaded.
     *  A document under it that belongs to the pull request and that the
     *  agent read in the review is quotable, as the agent read it. */
    path: z.string().min(1),
    kind: z.enum(['skill', 'doc', 'spec']),
    /** Another repository connected on the reviewed repository's
     *  integration (`owner/repo`); unset for the reviewed repository. */
    repository: z
        .string()
        .max(200)
        .regex(KNOWLEDGE_REPOSITORY_PATTERN)
        .optional(),
    /** Branch or tag of `repository`; unset reads its default branch. */
    ref: z.string().regex(KNOWLEDGE_REF_PATTERN).optional(),
    linkedTo: z.array(
        z.union([
            z.literal(KNOWLEDGE_MAIN_REVIEW_TARGET),
            z.object({ agentId: z.string().min(1) }),
        ]),
    ),
});

/**
 * How a skill or doc is named everywhere after it is read: its path in the
 * reviewed repository, or `owner/repo:path` in another one. The prompt shows
 * it, the agent cites it, and the quote gate reads it back by it.
 */
export function knowledgeSourcePath(item: {
    path: string;
    repository?: string;
}): string {
    return item.repository ? `${item.repository}:${item.path}` : item.path;
}

/** `owner/repo:path` split back into its repository and path; null for a
 *  path in the reviewed repository. */
export function parseKnowledgeSourcePath(
    qualified: string,
): { repository: string; path: string } | null {
    const at = (qualified ?? '').indexOf(':');
    if (at <= 0) return null;
    const repository = qualified.slice(0, at);
    const path = qualified.slice(at + 1);
    if (!path || !KNOWLEDGE_REPOSITORY_PATTERN.test(repository)) return null;
    return { repository, path };
}

/** One skill or doc is the same entry when its repository, path and kind
 *  match; the same path in two repositories is two entries. */
export function knowledgeItemKey(item: {
    path: string;
    kind: string;
    repository?: string;
}): string {
    const repository: unknown = item.repository;
    return `${item.kind}|${typeof repository === 'string' ? repository.toLowerCase() : ''}|${item.path}`;
}

/** The first value that appears twice, if any. */
export function firstDuplicate<T>(values: readonly T[]): T | undefined {
    const seen = new Set<T>();
    for (const value of values) {
        if (seen.has(value)) return value;
        seen.add(value);
    }
    return undefined;
}

/**
 * Knowledge links that name none of `agents` (the agents the saved level
 * runs). A dangling link would never load, and would silently start loading if an
 * agent with that id were created later.
 */
export function knowledgeLinkProblems(
    knowledge:
        | ReadonlyArray<{ path?: string; linkedTo?: readonly unknown[] }>
        | undefined,
    agents: ReadonlyArray<{ id?: string }> | undefined,
): string[] {
    const ids = new Set((agents ?? []).map((agent) => agent?.id));
    const problems: string[] = [];
    for (const item of knowledge ?? []) {
        for (const target of item?.linkedTo ?? []) {
            const agentId =
                target && typeof target === 'object'
                    ? (target as { agentId?: unknown }).agentId
                    : undefined;
            if (typeof agentId === 'string' && !ids.has(agentId)) {
                problems.push(
                    `${item.path} links to unknown agent "${agentId}"`,
                );
            }
        }
    }
    return problems;
}

/**
 * A stored skill or doc names its source with text only. A config written by
 * hand or as code can carry a `repository` or `ref` of another type, which no
 * repository is named by: such an item cannot be read.
 */
export function hasTextSource(item: {
    repository?: unknown;
    ref?: unknown;
}): boolean {
    const text = (value: unknown) =>
        value === undefined || value === null || typeof value === 'string';
    return text(item.repository) && text(item.ref);
}

/** The item is linked to the main review (the built-in agents). */
export function linksMainReview(item: {
    linkedTo?: readonly unknown[];
}): boolean {
    return (item.linkedTo ?? []).includes(KNOWLEDGE_MAIN_REVIEW_TARGET);
}

/** Glob characters that make a pattern segment more than a folder name:
 *  wildcards, classes, braces, an extglob opener or a leading negation. */
const SPEC_GLOB_SEGMENT = /[*?[\]{}]|[!+@]\(|^!/;

/**
 * Why a spec's path cannot be saved, if it cannot: it must stay inside the
 * reviewed repository, and start with a folder name, so that `**` or
 * `**\/*.md` never makes every file the agent reads quotable.
 */
function specPathProblem(path: string): string | undefined {
    // The matcher trims a pattern: ` /**` would match as `**`.
    if (
        path !== path.trim() ||
        /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(path)
    ) {
        return `${JSON.stringify(path)}: a spec pattern has no spaces around it and no invisible characters`;
    }
    const segments = path.replace(/^(\.\/)+/, '').split('/');
    if (
        path.startsWith('/') ||
        path.includes('\\') ||
        segments.some((segment) => segment === '..' || segment === '.git')
    ) {
        return `${path}: a spec pattern is a path inside the reviewed repository`;
    }
    if (!segments[0] || SPEC_GLOB_SEGMENT.test(segments[0])) {
        return `${path}: a spec pattern starts with a folder name, like openspec/changes/**`;
    }
    return undefined;
}

/**
 * Skills and docs that name their source wrongly: a `ref` without a
 * `repository` (the reviewed repository is always read on the PR's target
 * branch), two refs for one repository, the same entry twice, or a guide of
 * another repository linked to the main review. Guides of another repository
 * are for custom agents only: the main review has no quote gate to check a
 * rule it cites, and reaches team guides through coding-agent instructions.
 */
export function knowledgeSourceProblems(
    knowledge:
        | ReadonlyArray<{
              path?: string;
              kind?: string;
              repository?: string;
              ref?: string;
              linkedTo?: readonly unknown[];
          }>
        | undefined,
): string[] {
    const problems: string[] = [];
    const seen = new Set<string>();
    // One ref per repository: a review reads each repository at one branch,
    // and a citation names the repository, not the ref.
    const refs = new Map<string, { name: string; ref: string }>();
    for (const item of knowledge ?? []) {
        if (!item?.path || !item.kind) continue;
        if (!hasTextSource(item)) {
            problems.push(
                `${item.path} names its repository or ref with something other than text; use owner/repo and a branch or tag name`,
            );
            continue;
        }
        if (item.kind === 'spec') {
            if (item.repository) {
                problems.push(
                    `${knowledgeSourcePath({ path: item.path, repository: item.repository })} is a spec of another repository; a spec is read from the pull request, so link a pattern of the reviewed repository`,
                );
                continue;
            }
            const pathProblem = specPathProblem(item.path);
            if (pathProblem) {
                problems.push(pathProblem);
                continue;
            }
            if (linksMainReview(item)) {
                problems.push(
                    `${item.path} is a spec, which only custom agents follow; unlink it from the main review`,
                );
            }
        }
        if (item.repository) {
            const key = item.repository.toLowerCase();
            const ref = item.ref ?? '';
            const first = refs.get(key);
            if (!first) {
                refs.set(key, { name: item.repository, ref });
            } else if (first.ref !== ref) {
                problems.push(
                    `${item.repository} is read at both "${first.ref || 'its default branch'}" and "${ref || 'its default branch'}"; use one branch or tag per repository`,
                );
            }
        }
        if (item.ref && !item.repository) {
            problems.push(
                `${item.path} sets a ref but no repository; the reviewed repository is read on the pull request's target branch`,
            );
        }
        if (item.repository && linksMainReview(item)) {
            problems.push(
                `${knowledgeSourcePath({ path: item.path, repository: item.repository })} is a guide of another repository, which only custom agents follow; unlink it from the main review`,
            );
        }
        const key = knowledgeItemKey({
            path: item.path,
            kind: item.kind,
            repository: item.repository,
        });
        if (seen.has(key)) {
            problems.push(
                `${knowledgeSourcePath({ path: item.path, repository: item.repository })} is listed twice`,
            );
        }
        seen.add(key);
    }
    return problems;
}

export type CliToolSecret = z.infer<typeof cliToolSecretSchema>;
export type CliToolConfig = z.infer<typeof cliToolConfigSchema>;
export type CustomAgentPresentation = z.infer<
    typeof customAgentPresentationSchema
>;
export type CustomAgentConfig = z.infer<typeof customAgentConfigSchema>;
export type KnowledgeItem = z.infer<typeof knowledgeItemSchema>;
export type KnowledgeLinkTarget = KnowledgeItem['linkedTo'][number];

export interface ReviewOptions {
    bug?: boolean;
    performance?: boolean;
    security?: boolean;
    cross_file?: boolean; // Legacy — no longer shown in UI
    business_logic?: boolean;
}

export interface SummaryConfig {
    generatePRSummary?: boolean;
    customInstructions?: string;
    behaviourForExistingDescription?: BehaviourForExistingDescription;
    behaviourForNewCommits?: BehaviourForNewCommits;
}

export interface SuggestionControlConfig {
    severityLevelFilter?: SeverityLevel;
    applyFiltersToKodyRules?: boolean; // Default: false - applies the severity filter to Kody Rules too
}

/**
 * Business Logic settings as stored. Primitives and arrays only, so the
 * settings form tracks the level (global, repository, directory) per field.
 */
export type BusinessLogicConfig = {
    /** `auto`, or the integration id of the connected plugin to read tasks from. */
    taskSource?: string;
    /** For a custom plugin: the tool that reads one task by its id. */
    taskSourceTool?: string;
    /**
     * How the team writes a task id the built-in shapes miss (`sc-123`,
     * `T1234`). A regex; its first group, when it has one, is the id.
     */
    taskIdPattern?: string;
    criteriaLocation?: 'auto' | 'heading' | 'field';
    /** The heading the criteria sit under, when `criteriaLocation` is `heading`. */
    criteriaHeading?: string;
    /** The field the criteria live in, when `criteriaLocation` is `field`. */
    criteriaField?: string;
    teamGuidance?: string;
    commentWhenMet?: boolean;
    /**
     * When the automatic review checks a PR again after a push: while the
     * last check failed (default), on every push, or only on request.
     */
    recheckOn?: 'failing' | 'push' | 'request';
    /** A PR that references no task fails instead of being skipped. */
    requireTask?: boolean;
};

/**
 * How deep a review goes. `balanced` (the default) runs the generalist;
 * `heavy` adds the M3 lenses and routes the `codeReviewHeavy` model; `ultra`
 * runs the heavy review on each of the org's three Ultra models and merges
 * them (libs/ee/ultra-review). All three are set in settings. `fast` is only set by the CLI's `--fast`, and
 * `deep` by nothing today (#2367).
 */
export type ReviewMode = 'fast' | 'balanced' | 'heavy' | 'ultra' | 'deep';

/** The review modes a team can pick in settings or in kodus-config.yml. */
export const SELECTABLE_REVIEW_MODES = ['balanced', 'heavy', 'ultra'] as const;

export type CodeReviewConfig = {
    ignorePaths: string[];
    reviewMode?: ReviewMode;
    /** Independent of automatic PR approval. */
    riskAssessmentActive?: boolean;
    riskCriteria?: RiskCriterion[];
    riskReviewRouting?: RiskReviewRouting;
    /** Runtime metadata; never a saved configuration choice. */
    riskAssessmentMayBeActive?: boolean;
    approvalSettingsMayVaryByDirectory?: boolean;
    reviewSettingsError?: string;
    /** Invalid review settings dropped a list of who can dismiss findings. */
    findingDismissalUnreadable?: boolean;
    approvalPolicySource?: 'legacy' | 'named';
    riskAssessmentSource?: 'legacy' | 'independent';
    reviewOptions: ReviewOptions;

    /**
     * How Kody takes part in the conversation on a pull request (#2576).
     * `implicitReplies: false` makes Kody answer an unmentioned reply in its
     * own review thread only when someone writes `@kody`; the default keeps
     * the classifier deciding, as it has since #1946.
     */
    conversation?: {
        implicitReplies?: boolean;
    };

    /**
     * Who may dismiss Kody's findings, by replying in their thread or
     * resolving it (#2952). Absent or empty: anyone. Repository scope only.
     */
    findingDismissal?: FindingDismissalConfig;

    /** How the PR is checked against the task it references (Business Logic). */
    businessLogic?: BusinessLogicConfig;

    /**
     * Deterministic evidence sources. Off by default: reading a customer's CI
     * costs API calls on every review, so it stays opt-in until something
     * consumes the result.
     */
    deterministicEvidence?: {
        /** Read check runs / statuses the customer's own pipeline produced. */
        ciChecks?: boolean;
        /**
         * Per-tool switch. `auto` runs a tool only when the customer's CI has
         * no equivalent analysis; `on` runs it regardless; absent is off.
         */
        /**
         * Per tool: on or off. An enabled tool still stands down when the
         * repository's own CI already covers its category.
         */
        tools?: Record<string, boolean>;
    };
    ignoredTitleKeywords: string[];
    baseBranches: string[];
    automatedReviewActive: boolean;
    runtimeEnabled?: boolean;
    runtimePolicy?: {
        mode?: 'off' | 'manual' | 'risk' | 'automatic';
        riskUnavailable?: 'off' | 'manual';
    };
    showStatusFeedback?: boolean;
    reviewCadence: ReviewCadence;
    summary: SummaryConfig;
    languageResultPrompt: string;
    kodyRules?: Partial<IKodyRule>[];
    kodyMemoryRules?: Partial<IKodyRule>[];
    suggestionControl?: SuggestionControlConfig;
    pullRequestApprovalActive: boolean;
    /** Ordered OR of enabled policies; each policy's conditions are AND. */
    approvalPolicies?: NamedApprovalPolicy[];
    /** Optional approval scope. Each list is OR internally; both lists together require both matches. */
    approvalLabels?: string[];
    approvalAuthors?: string[];
    /** When enabled, only a low-risk judgment on the reviewed head can approve. */
    approvalRiskActive?: boolean;
    approvalRiskInstructions?: string;
    humanReviewLabelEnabled?: boolean;
    humanReviewLabelName?: string;
    /** Explicit team vetoes, independent of the calculated area map. */
    approvalSensitivePaths?: string[];
    kodusConfigFileOverridesWebPreferences: boolean;
    isRequestChangesActive?: boolean;
    kodyRulesGeneratorEnabled?: boolean;
    // Pause rules Cockpit labels ignored or noisy (daily analytics cron).
    kodyRulesAutoPauseEnabled?: boolean;
    // Provider-native user ids whose review comments are EXCLUDED when learning
    // Kody Rules from past reviews. Denylist: empty/absent = learn from everyone.
    kodyLearningExcludedReviewers?: string[];
    kodyKnowledgeApproval?: KodyKnowledgeApprovalConfig;
    reviewModeConfig?: ReviewModeConfig;
    // Reviews read the repo's coding-agent instructions (CLAUDE.md, AGENTS.md,
    // .cursor/rules, ...). It never imports those files as Kody Rules.
    repoInstructionsEnabled?: boolean;
    configLevel?: ConfigLevel;
    directoryId?: string;
    directoryPath?: string;
    directoryFolders?: Array<{ id: string; name: string; path: string }>;
    /** Top-level keys of the repository's kodus-config.yml that the review
     *  ignored (not settings of the file); set only when there were some. */
    kodusConfigFileDroppedKeys?: string[];
    runOnDraft?: boolean;
    codeReviewVersion?: CodeReviewVersion;
    byokConfig?: NormalizedModel;
    /**
     * The single model slot the run resolved for the `codeReview` task via the
     * v2 resolver (`resolveTaskModel` / `StaticTaskStrategy`). This is the
     * native replacement for the internal `byokConfig.main` intermediate:
     * downstream pipeline stages read their telemetry/limit metadata
     * (`provider`, `maxInputTokens`, `maxConcurrentRequests`) off this resolved
     * slot instead of the `{main,fallback}` shape. `null`/absent means the run
     * resolved the env/managed default (no BYOK). Carries CIPHERTEXT apiKey —
     * decryption happens only inside `buildModelFromSlot`.
     */
    resolvedModelSlot?: NormalizedModel;
    /**
     * Optional override for the BYOK *main* model used to run code reviews.
     * Empty string '' means "inherit": directory -> repository -> the main
     * model defined in the BYOK settings page.
     *
     * Legacy NAME-based override, kept during the transition window (D-05).
     * Superseded by `byokModelId` going forward; the routing resolver reads
     * `byokModelId` first and only falls back to this NAME when it is absent.
     */
    byokModel?: string;
    /**
     * Id-based BYOK model override (Phase 4). References a v2 `models[]` entry
     * by its stable `id` (BYOKConfig.models[].id), so the routing resolver
     * addresses the exact model regardless of a later rename. This is the top
     * of the routing precedence chain (folder/repo override > task override >
     * default). Empty/absent means "inherit"; when both `byokModelId` and the
     * legacy `byokModel` are set, the id wins.
     */
    byokModelId?: string;
    /** @deprecated Reflection/verify was removed — it hurt recall more than it helped precision. */
    enableReflection?: boolean;
    /**
     * Optional overrides for v2 prompts (categories and severity guidance only).
     * These influence only the system prompt used during suggestion generation.
     */
    v2PromptOverrides?: {
        categories?: {
            /**
             * Additional or replacement description bullets for each label.
             * Labels are fixed to: bug, performance, security.
             */
            descriptions?: {
                bug?: string;
                performance?: string;
                security?: string;
            };
        };
        severity?: {
            /**
             * Optional flag bullet points per level to guide classification.
             * Levels are fixed to: critical, high, medium, low.
             */
            flags?: {
                critical?: string;
                high?: string;
                medium?: string;
                low?: string;
            };
        };
        generation?: {
            main?: string;
        };
    };
    contextReferenceId?: string;
    contextRequirementsHash?: string;
    enableCommittableSuggestions?: boolean;
    /** Experimental A/B (default off): when true, the finder's readFile returns
     *  a symbol outline for range-less reads of large files instead of dumping
     *  the head — fewer model tokens. Threaded to ReviewAgentInput.outlineFirst. */
    outlineFirst?: boolean;
    /**
     * Cross-repo context (#1576): sibling repositories the agent may grep/read
     * during review. Empty/absent → feature fully off. Only repos already
     * connected to the same organization are accepted (validated at review
     * time). Soft cap of 3 per review.
     *
     * Runtime engine lives under `libs/ee/linked-repositories` (Enterprise
     * License) and is plan-gated to Teams / Enterprise.
     *
     * ```yaml
     * linkedRepositories:
     *   - repository: "org/backend-api"
     *     instructions: "REST API this frontend consumes"
     *     ref: main   # optional
     * ```
     */
    linkedRepositories?: LinkedRepositoryConfig[];
    /**
     * Team-defined review agents (#2172), same cascade as `reviewOptions`.
     * `level` records where an entry was declared once the cascade merged it.
     */
    customAgents?: Array<CustomAgentConfig & { level?: ConfigLevel }>;
    /** Skills and docs in the repository, linked to the main review or to agents. */
    knowledge?: KnowledgeItem[];
    // This is the default branch of the repository, used only during the review process
    // This field is populated dynamically from the API (GitHub/GitLab) and should NOT be saved to the database
    // It represents the repository's default branch (e.g., 'main', 'develop') that comes from the code management platform
    baseBranchDefault?: string;
};

/**
 * One linked repository used as cross-repo review context.
 * See `linkedRepositories` on {@link CodeReviewConfig}.
 */
export type LinkedRepositoryConfig = {
    /** Full name of the linked repo (`owner/repo`). */
    repository: string;
    /** Free-text hint for the agent (what the link is for). */
    instructions?: string;
    /** Optional ref pin. When omitted, cascade: PR head branch → default branch. */
    ref?: string;
};

export type CodeReviewConfigWithoutLLMProvider = Omit<
    CodeReviewConfig,
    'languageResultPrompt'
>;

export type CodeReviewConfigWithRepositoryInfo = Omit<
    CodeReviewConfig,
    'languageResultPrompt'
> & {
    id: string;
    name: string;
    isSelected?: boolean;
};

// Omit every configuration that isn't present on the kodus configuration file.
export type KodusConfigFile = DeepPartial<
    Omit<CodeReviewConfig, 'languageResultPrompt' | 'kodyRules'>
> & {
    version: string;
    customMessages?: Pick<
        IPullRequestMessages,
        | 'startReviewMessage'
        | 'endReviewMessage'
        | 'errorReviewMessage'
        | 'globalSettings'
    >;
};

export type ReviewCadence = {
    type: ReviewCadenceType;
    timeWindow?: number;
    pushesToTrigger?: number;
};

export interface AutomaticReviewStatus {
    previousStatus: ReviewCadenceState;
    currentStatus: ReviewCadenceState;
    reasonForChange?: string;
    pauseCommentId?: string;
}
