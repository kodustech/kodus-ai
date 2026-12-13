/**
 * Structured warnings emitted when the pipeline drops review fidelity to
 * fit a small model context window. Surfaced to the user as a collapsible
 * notice in the end-review PR comment; also captured in telemetry so we
 * can roll up "how often does each kind fire" per provider.
 *
 * PR1 ships the types + dedup helper but does NOT emit warnings anywhere
 * yet — `resolveAdaptiveProfile` still returns full-fidelity flags so no
 * strategy fires. PR2/PR3 wire emission per strategy.
 */

import type { ModelFailoverEvent } from '@libs/llm/model-failover';

export type ReviewWarningKind =
    /** Compact system prompt was used (workflow/rules trimmed). */
    | 'PROMPT_COMPACTED'
    /** Pre-computed call graph was omitted from the user prompt. */
    | 'CALLGRAPH_DROPPED'
    /** All file diffs rendered as hunk headers only. */
    | 'HUNK_HEADERS_ONLY'
    /** At least one file's diff was truncated to the max-chars cap, or cut
     *  at the patch line limit (MAX_PATCH_LINES). */
    | 'DIFF_TRUNCATED'
    /** Low-signal files (tests/md/css) dropped even in deep mode. */
    | 'LOW_SIGNAL_FILES_DROPPED'
    /** Verifier / second-chance / rescue passes skipped. */
    | 'HEAVY_PASSES_SKIPPED'
    /** The BYOK main provider failed and the review ran on the fallback. */
    | 'PROVIDER_FALLBACK'
    /** Kody Rules were not judged because the context they declared they need
     *  could not be retrieved from the repository. */
    | 'RULE_CONTEXT_UNAVAILABLE'
    /** A finding's `improvedCode` was empty, identical to `existingCode`, or
     *  syntactically truncated, so it was published as a plain comment with
     *  no code block instead of the (unusable) fix. */
    | 'BAD_FIX_DOWNGRADED'
    /** No repository checkout: the agents reviewed the diff alone, with no
     *  tools and no call graph. */
    | 'SANDBOX_UNAVAILABLE'
    /** The repository was checked out, but building the call graph failed. */
    | 'CALLGRAPH_FAILED'
    /** Findings were dropped because the file they named is not in the PR. */
    | 'SUGGESTIONS_DROPPED_PATH_MISMATCH'
    /** Some Kody Rules checks failed to run; the others still posted. */
    | 'KODY_RULES_PARTIAL'
    /** A finding's verify run failed, so it was not published (#2171). */
    | 'VERIFY_UNAVAILABLE'
    /** A linked skill has no SKILL.md on the PR's target branch. */
    | 'SKILL_NOT_FOUND'
    /** A linked skill breaks the skill format, so it was not loaded. */
    | 'SKILL_INVALID'
    /** The PR edits a linked skill or doc; the target-branch version was used. */
    | 'SKILL_CHANGED_IN_PR'
    /** A linked doc is absent on the PR's target branch. */
    | 'DOC_NOT_FOUND'
    /** A skill body or the linked docs were cut to fit their budget. */
    | 'KNOWLEDGE_TRUNCATED'
    /** No linked skill or doc could be read; the review ran without them. */
    | 'KNOWLEDGE_UNAVAILABLE'
    /** A skill declares requirements the reviewer may not meet. */
    | 'SKILL_COMPATIBILITY'
    /** A custom agent's CLI could not be installed or fenced in the sandbox,
     *  so the agent ran without that tool. */
    | 'CLI_INSTALL_FAILED'
    /** Linked repositories were armed for this PR but there was no checkout
     *  to read them from, so the review stayed single-repo. */
    | 'CROSS_REPO_UNAVAILABLE'
    /** A custom agent would have had astGrep, but the sandbox has no ast-grep
     *  binary, so the agent ran without structural search. */
    | 'AST_GREP_UNAVAILABLE'
    /** kodus-config.yml has a key that is configured only in the app
     *  (customAgents, knowledge); the review ignored it. */
    | 'CONFIG_FILE_KEY_IGNORED';

export type ReviewWarningReason =
    | 'small_context_window'
    /** The configured main provider errored, so the review used the fallback. */
    | 'provider_failover'
    /** The repository could not be looked at, so a declared context need went
     *  unmet. */
    | 'lookup_unavailable'
    /** `improvedCode` failed the publication gate (issue #1833). */
    | 'unusable_fix'
    /** The sandbox could not be created for this review. */
    | 'sandbox_unavailable'
    /** The call graph build threw during the review. */
    | 'callgraph_failed'
    /** A finding named a file outside the PR's changed files. */
    | 'path_mismatch'
    /** A Kody Rules judge shard errored. */
    | 'judge_shard_failed'
    | 'evidence_deadline'
    /** The prompt did not fit the single-batch budget on a large PR. */
    | 'large_pr'
    /** The verifier's model call failed (provider error, 429, abort). */
    | 'verify_failed'
    /** A linked skill or doc could not be used as configured. */
    | 'knowledge'
    /** A custom agent CLI failed its install or network fence. */
    | 'cli_install_failed'
    /** A review tool the agent is configured for is missing from the sandbox. */
    | 'tool_unavailable'
    /** The repository's kodus-config.yml holds a key the review does not read. */
    | 'config_file'
    /** A file's patch was longer than the line limit the diff is built with. */
    | 'patch_line_limit';

export interface ReviewWarning {
    kind: ReviewWarningKind;
    reason: ReviewWarningReason;
    /** Model context window that forced a fidelity drop. Not meaningful for
     *  provider-failover warnings (set to 0). */
    contextWindowTokens: number;
    modelName: string;
    /** Optional free-form context (e.g. "3 files dropped: foo.test.ts, ..."). */
    detail?: string;
    /** Titles of the Kody Rules this warning is about, kept structured so the
     *  end-review PR comment can render them without parsing `detail`. Only
     *  `RULE_CONTEXT_UNAVAILABLE` populates it. */
    ruleTitles?: string[];
    /** Agent that emitted the warning. Cleared on dedup when multiple agents
     *  emit the same warning, since the underlying cause is pipeline-wide. */
    agentName?: string;
}

/**
 * Build the notice shown (in the admin dashboard, via
 * dataExecution.reviewWarnings) when an agent's BYOK main provider failed and
 * the review completed on the configured fallback. `contextWindowTokens` is 0
 * because it is a provider-health signal, not a context-window fidelity drop —
 * so per-agent duplicates fold to a single dashboard entry.
 */
export function buildProviderFallbackWarning(params: {
    failedModel: string;
    usedModel: string;
    agentName?: string;
}): ReviewWarning {
    return {
        kind: 'PROVIDER_FALLBACK',
        reason: 'provider_failover',
        contextWindowTokens: 0,
        modelName: params.usedModel,
        detail: `main provider ${params.failedModel} failed; review ran on fallback ${params.usedModel}`,
        agentName: params.agentName,
    };
}

/**
 * One PROVIDER_FALLBACK warning per model the review fell back to, merged into
 * the run's warnings. Leaves `warnings` untouched when nothing failed over.
 */
export function withFallbackWarnings(
    warnings: ReviewWarning[] | undefined,
    failovers: Array<Pick<ModelFailoverEvent, 'failedModel' | 'usedModel'>>,
): ReviewWarning[] | undefined {
    if (!failovers.length) {
        return warnings;
    }
    return dedupReviewWarnings([
        ...(warnings ?? []),
        ...failovers.map((f) =>
            buildProviderFallbackWarning({
                failedModel: f.failedModel,
                usedModel: f.usedModel,
            }),
        ),
    ]);
}

/**
 * Losses a review used to record only in its logs (#2066): the review still
 * succeeds, so without these it reads exactly like a full one. Admin-facing
 * (dashboard, doctor); none of them is rendered in the PR comment.
 */
export function buildSandboxUnavailableWarning(params: {
    modelName: string;
    /** A capacity wait that ran out, when that is why there is no sandbox: it replaces the generic start. */
    reason?: string;
    /** Why, in words for the team, when the cause is theirs to act on. */
    cause?: string;
}): ReviewWarning {
    const detail = `${params.reason ? `${params.reason}; ` : 'the repository could not be checked out, '}so the review read only the diff (no tools, no call graph)`;
    return {
        kind: 'SANDBOX_UNAVAILABLE',
        reason: 'sandbox_unavailable',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: params.cause ? `${detail}. ${params.cause}` : detail,
    };
}

/** Only when the boundary gate armed the linked repositories and the review
 *  had no checkout to read them: a gate that did not arm is not a loss. */
export function crossRepoUnavailableWarning(params: {
    configured: number;
    gateActive: boolean;
    hasAccess: boolean;
    hasCheckout: boolean;
    modelName: string;
}): ReviewWarning | undefined {
    if (
        params.configured === 0 ||
        !params.gateActive ||
        params.hasAccess ||
        params.hasCheckout
    ) {
        return undefined;
    }
    return {
        kind: 'CROSS_REPO_UNAVAILABLE',
        reason: 'sandbox_unavailable',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: `${params.configured} linked repositories were not read: the review had no repository checkout`,
    };
}

/** Files whose line-numbered diff stops at MAX_PATCH_LINES (#2206): without
 *  this the review reads like it saw the whole file. */
export function buildPatchLineLimitWarning(params: {
    filenames: string[];
    maxLines: number;
}): ReviewWarning {
    return {
        kind: 'DIFF_TRUNCATED',
        reason: 'patch_line_limit',
        contextWindowTokens: 0,
        modelName: '',
        detail: `${params.filenames.length} file diff(s) cut at ${params.maxLines} lines, the rest was not reviewed: ${params.filenames.join(', ')}`,
    };
}

export function buildCallGraphFailedWarning(params: {
    modelName: string;
    /** Short sanitized reason the graph failed, when known. */
    cause?: string;
}): ReviewWarning {
    const detail =
        'the call graph could not be built, so the review ran without knowing who calls the changed code';
    const cause = params.cause?.trim();
    return {
        kind: 'CALLGRAPH_FAILED',
        reason: 'callgraph_failed',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: cause ? `${detail}. ${cause}` : detail,
    };
}

export function buildPathMismatchWarning(params: {
    count: number;
    modelName: string;
    agentName: string;
}): ReviewWarning {
    return {
        kind: 'SUGGESTIONS_DROPPED_PATH_MISMATCH',
        reason: 'path_mismatch',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: `${params.agentName}: ${params.count} finding(s) dropped because the file they named is not in the pull request`,
        agentName: params.agentName,
    };
}

export function buildVerifyUnavailableWarning(params: {
    count: number;
    modelName: string;
    agentName: string;
}): ReviewWarning {
    return {
        kind: 'VERIFY_UNAVAILABLE',
        reason: 'verify_failed',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: `${params.agentName}: ${params.count} finding(s) not posted because their verification failed to run`,
        agentName: params.agentName,
    };
}

export function buildCliInstallFailedWarning(params: {
    agentName: string;
    cliName: string;
    reason: string;
}): ReviewWarning {
    return {
        kind: 'CLI_INSTALL_FAILED',
        reason: 'cli_install_failed',
        contextWindowTokens: 0,
        modelName: '',
        detail: `${params.agentName}: CLI "${params.cliName}" unavailable (${params.reason}); the agent ran without it`,
        agentName: params.agentName,
    };
}

export function buildAstGrepUnavailableWarning(params: {
    agentName: string;
}): ReviewWarning {
    return {
        kind: 'AST_GREP_UNAVAILABLE',
        reason: 'tool_unavailable',
        contextWindowTokens: 0,
        modelName: '',
        detail: `${params.agentName}: ast-grep is not installed in the sandbox; the agent ran without astGrep (structural search and its rules)`,
        agentName: params.agentName,
    };
}

/**
 * Keys a team may write in kodus-config.yml that the review does not read
 * there: custom agents and their skills and docs are configured in the app
 * only. The file loader drops every unknown key; these two are named back to
 * the team, because an agent written in the file and never run reads exactly
 * like an agent that found nothing.
 */
const CONFIG_FILE_KEYS_SET_IN_APP: Record<string, string> = {
    customAgents:
        'kodus-config.yml: customAgents is not read from this file; configure custom agents in the app.',
    knowledge:
        'kodus-config.yml: knowledge is not read from this file; link skills and docs to a custom agent in the app.',
};

/** The warning for the app-only keys among `fileKeys`; undefined when the
 *  file has none of them. */
export function buildConfigFileKeysIgnoredWarning(
    fileKeys: readonly string[] | undefined,
): ReviewWarning | undefined {
    const inFile = new Set(fileKeys ?? []);
    const lines = Object.keys(CONFIG_FILE_KEYS_SET_IN_APP)
        .filter((key) => inFile.has(key))
        .map((key) => CONFIG_FILE_KEYS_SET_IN_APP[key]);
    if (!lines.length) return undefined;
    return {
        kind: 'CONFIG_FILE_KEY_IGNORED',
        reason: 'config_file',
        contextWindowTokens: 0,
        modelName: '',
        detail: lines.join(' '),
    };
}

/**
 * The end-review comment's line for an ignored kodus-config.yml key. Unlike
 * the fidelity warnings it goes on the pull request: whoever edits the file
 * reads the review there, not in the dashboard.
 */
export function formatConfigFileNotice(
    warnings: readonly ReviewWarning[] | undefined,
): string {
    const details = (warnings ?? [])
        .filter((w) => w?.kind === 'CONFIG_FILE_KEY_IGNORED' && w.detail)
        .map((w) => w.detail!);
    if (!details.length) return '';
    return `\n\n> ⚠️ ${details.join(' ')}`;
}

export function buildKodyRulesPartialWarning(params: {
    failed: number;
    total: number;
    modelName: string;
    agentName: string;
}): ReviewWarning {
    return {
        kind: 'KODY_RULES_PARTIAL',
        reason: 'judge_shard_failed',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: `${params.failed} of ${params.total} Kody Rules check(s) failed to run; the rules on them were not applied`,
        agentName: params.agentName,
    };
}

/**
 * Fold duplicate warnings across the per-agent fan-out. Without this the
 * end-review comment would render the same `PROMPT_COMPACTED` notice 4
 * times (bug + security + performance + kody-rules).
 *
 * Small-context-window warnings and provider-fallback warnings stay keyed
 * per model/window so multi-model fidelity and failover notices remain
 * distinct. All other warnings group by `(kind, reason)` so multi-agent runs
 * across different models collapse into one notice; when merged entries carry
 * distinct details, each detail is preserved without dropping information.
 *
 * Order is preserved by first occurrence so the user sees them in the
 * order strategies fired.
 */
export function dedupReviewWarnings(
    warnings: ReviewWarning[],
): ReviewWarning[] {
    if (warnings.length === 0) return [];

    const byKey = new Map<string, ReviewWarning>();
    const detailsByKey = new Map<string, Map<string, string[]>>();

    for (const w of warnings) {
        const key =
            w.reason === 'small_context_window' ||
            w.kind === 'PROVIDER_FALLBACK'
                ? `${w.kind}::${w.modelName}::${w.contextWindowTokens}`
                : `${w.kind}::${w.reason}`;
        const existing = byKey.get(key);
        if (!existing) {
            byKey.set(key, {
                ...w,
                ...(w.ruleTitles ? { ruleTitles: [...w.ruleTitles] } : {}),
            });
            const details = new Map<string, string[]>();
            if (w.detail) {
                details.set(w.detail, w.agentName ? [w.agentName] : []);
            }
            detailsByKey.set(key, details);
            continue;
        }
        // Merging a second occurrence: warning is no longer agent-specific.
        existing.agentName = undefined;
        if (w.detail) {
            const seen = detailsByKey.get(key) ?? new Map<string, string[]>();
            const agents = seen.get(w.detail) ?? [];
            if (w.agentName && !agents.includes(w.agentName)) {
                agents.push(w.agentName);
            }
            seen.set(w.detail, agents);
            detailsByKey.set(key, seen);
        }
        // Titles union, not overwrite: a rule skipped by a second emitter has
        // to stay named in the PR comment.
        if (w.ruleTitles?.length) {
            const merged = existing.ruleTitles ?? [];
            for (const title of w.ruleTitles) {
                if (!merged.includes(title)) merged.push(title);
            }
            existing.ruleTitles = merged;
        }
    }

    // Stitch comma-joined details back onto the surviving entries.
    for (const [key, entry] of byKey) {
        const details = detailsByKey.get(key);
        if (details && details.size > 0) {
            const pairs = Array.from(details.entries());
            if (
                pairs.length === 1 ||
                entry.reason === 'small_context_window'
            ) {
                entry.detail = pairs.map(([detail]) => detail).join(', ');
            } else {
                entry.detail = pairs
                    .map(([detail, agents]) => {
                        if (agents.length === 0) return detail;
                        const prefix = `${agents.join('/')}: `;
                        return detail.startsWith(prefix)
                            ? detail
                            : `${prefix}${detail}`;
                    })
                    .join(', ');
            }
        }
    }

    return Array.from(byKey.values());
}

/**
 * Build the notice for Kody Rules that were NOT judged because the repository
 * context they declared they need could not be retrieved (issue #1826).
 *
 * A skipped rule has to be visible: silence here reads exactly like "your rule
 * found nothing", which is the failure the whole feature exists to remove. Like
 * the provider-failover notice this is a capability signal, not a
 * context-window fidelity drop, so `contextWindowTokens` is 0 and per-agent
 * duplicates fold to one entry.
 */
export function buildRuleContextUnavailableWarning(params: {
    skippedRuleTitles: string[];
    modelName: string;
    agentName?: string;
}): ReviewWarning {
    const titles = params.skippedRuleTitles.join(', ');
    return {
        kind: 'RULE_CONTEXT_UNAVAILABLE',
        reason: 'lookup_unavailable',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: `${params.skippedRuleTitles.length} Kody Rule(s) were not evaluated because the repository context they need could not be retrieved: ${titles}`,
        ruleTitles: [...params.skippedRuleTitles],
        agentName: params.agentName,
    };
}

/**
 * Build the notice for findings dropped by the `improvedCode` publication
 * gate (issue #1833) — empty, identical to `existingCode`, prose-only, or
 * truncated fixes. A silent drop here would look like the review found less
 * than it did; this makes the count visible instead of just quietly shrinking
 * the suggestion list. `contextWindowTokens` is 0 for the same reason as the
 * other capability-signal warnings above: it is not a fidelity trade-off.
 */
export function buildBadFixDowngradedWarning(params: {
    count: number;
    modelName: string;
    agentName?: string;
}): ReviewWarning {
    return {
        kind: 'BAD_FIX_DOWNGRADED',
        reason: 'unusable_fix',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: `${params.count} suggestion(s) were published without their code suggestion because the proposed fix was empty, identical to the existing code, or truncated`,
        agentName: params.agentName,
    };
}

/**
 * An agent that degrades so badly it cannot report a result still has something
 * the PR must say. `Promise.allSettled` keeps only a fulfilled agent's
 * `warnings`, so a thrown agent used to lose them: the Kody Rules all-skipped
 * escalation named every skipped rule in its message, and that message is
 * rendered only for a FAILED review — kody-rules is not critical, so the review
 * is partial and the names never reached the PR (Verifier round 2, gap 2).
 * Carrying them on the error lets the orchestrator harvest them on rejection,
 * so the escalation and the notice say the same thing.
 */
export class AgentDegradedError extends Error {
    constructor(
        message: string,
        readonly warnings: ReviewWarning[],
    ) {
        super(message);
        this.name = 'AgentDegradedError';
    }
}

/** The warnings an agent attached to whatever it threw, if any. */
export function warningsFromError(err: unknown): ReviewWarning[] {
    const carried = (err as { warnings?: unknown } | null)?.warnings;
    return Array.isArray(carried) ? (carried as ReviewWarning[]) : [];
}
