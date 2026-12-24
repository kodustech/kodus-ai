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

import type { RepoLookupCause } from '@libs/code-review/infrastructure/agents/collaborators/repo-lookup';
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
    /** Kody Rules that look up symbol references were judged on the diff
     *  alone where the change named no definition to search for (#2947).
     *  Informational, for the app: the rule was judged. */
    | 'RULE_JUDGED_ON_DIFF'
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
    | 'CONFIG_FILE_KEY_IGNORED'
    /** Heavy mode's specialist lenses whose model call failed (429, timeout,
     *  provider error): their findings are missing from the review. */
    | 'HEAVY_LENSES_FAILED';

export type ReviewWarningReason =
    | 'small_context_window'
    /** The configured main provider errored, so the review used the fallback. */
    | 'provider_failover'
    /** The repository could not be looked at, so a declared context need went
     *  unmet. Kept for warnings stored before the cause was recorded; new
     *  RULE_CONTEXT_UNAVAILABLE warnings carry their cause instead (#2947). */
    | 'lookup_unavailable'
    /** The Git host refused Kodus's network. */
    | 'git_host_blocked'
    /** The Git host refused the integration's credentials for the repository. */
    | 'repository_access'
    /** The checkout existed, but reading it failed. */
    | 'lookup_failed'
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
    | 'patch_line_limit'
    /** The change named no definition to search the repository for. */
    | 'no_symbol_to_search'
    /** A heavy-mode lens's model call threw or ended in the runner's error state. */
    | 'lens_failed';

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
     *  `RULE_CONTEXT_UNAVAILABLE` and `RULE_JUDGED_ON_DIFF` populate it. */
    ruleTitles?: string[];
    /** Rules of `ruleTitles` judged on some files and not evaluated on others,
     *  by title: how many files they were not evaluated on, of how many, and
     *  the first of those files (#2947). A title absent here was not evaluated
     *  on any file. The PR shows the count; the app shows the files. */
    ruleSkippedFiles?: Record<string, RuleSkippedFiles>;
    /** Lenses (ids, no `lens-` prefix) whose call failed, and lenses that ran
     *  in some batch. Kept structured so dedup can rebuild `detail` and the PR
     *  line can count them. Only `HEAVY_LENSES_FAILED` populates them. */
    lensesFailed?: string[];
    lensesRan?: string[];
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
}): ReviewWarning {
    return {
        kind: 'CALLGRAPH_FAILED',
        reason: 'callgraph_failed',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: 'the call graph could not be built, so the review ran without knowing who calls the changed code',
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

const lensId = (label: string): string => label.replace(/^lens-/, '');

function lensCounts(w: Pick<ReviewWarning, 'lensesFailed' | 'lensesRan'>) {
    const failed = new Set(w.lensesFailed ?? []);
    const ran = new Set(w.lensesRan ?? []);
    return {
        failed: failed.size,
        total: new Set([...failed, ...ran]).size,
        // Lenses that failed in one batch and answered in another: their
        // findings are missing only on part of the PR.
        partial: [...failed].filter((l) => ran.has(l)).length,
    };
}

/** The part of the sentence after the subject, shared by the warning's
 *  `detail` and the PR line so the two never drift. */
function lensesFailedSentence(
    w: Pick<ReviewWarning, 'lensesFailed' | 'lensesRan'>,
    allFailedTail: string,
): string {
    const { failed, total, partial } = lensCounts(w);
    if (failed === total && partial === 0) {
        return `all ${total} specialist lenses failed; ${allFailedTail}`;
    }
    const of = `${failed} of ${total} specialist lenses failed`;
    if (partial === 0) return `${of}, so their findings are missing.`;
    if (partial === failed) {
        return `${of} on part of the PR, so their findings there are missing.`;
    }
    return `${of}, ${partial} of them on part of the PR, so their findings are missing.`;
}

/**
 * One warning for a model's heavy-mode lenses that failed. `failed` and `ran`
 * are lens labels, each unioned across batches by the batch runner: a batch
 * with no failure records no warning of its own, so the labels travel as data
 * (otherwise 9 lenses failing in batch 1 and running in batch 2 would read as
 * "generalist alone"). The detail names the lenses, never the provider's
 * error text, which can echo anything the request carried.
 */
export function buildHeavyLensesFailedWarning(params: {
    failed: string[];
    ran: string[];
    modelName: string;
    agentName?: string;
}): ReviewWarning {
    const lensesFailed = [...new Set(params.failed.map(lensId))];
    const lensesRan = [...new Set(params.ran.map(lensId))];
    return {
        kind: 'HEAVY_LENSES_FAILED',
        reason: 'lens_failed',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: heavyLensesDetail(params.modelName, lensesFailed, lensesRan),
        lensesFailed,
        lensesRan,
        agentName: params.agentName,
    };
}

function heavyLensesDetail(
    modelName: string,
    lensesFailed: string[],
    lensesRan: string[],
): string {
    const sentence = lensesFailedSentence(
        { lensesFailed, lensesRan },
        'the findings come from the generalist alone.',
    );
    return `${modelName ? `${modelName}: ` : ''}${sentence} Failed: ${lensesFailed.join(', ')}.`;
}

/** A BYOK model name is customer-written text and lands in a PR comment:
 *  keep only characters that cannot form Markdown, a mention or a line break. */
function publishableModelName(name: string): string {
    const safe = name
        .replace(/_/g, '-')
        .replace(/[^A-Za-z0-9.:/+ -]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    // The tail is kept: BYOK identifiers that share a long prefix differ there.
    return safe.length > 80 ? `${safe.slice(0, 40)}...${safe.slice(-37)}` : safe;
}

/**
 * The final comment's line for lenses that failed, one per model. Heavy reads
 * `Heavy review: ...`; Ultra names the model, since each model runs its own
 * lenses.
 */
export function formatHeavyLensesNotices(
    warnings: readonly ReviewWarning[] | undefined,
    options: { ultra?: boolean } = {},
): string[] {
    return (warnings ?? [])
        .filter(
            (w) => w?.kind === 'HEAVY_LENSES_FAILED' && w.lensesFailed?.length,
        )
        .map((w) => {
            if (!options.ultra) {
                return `Heavy review: ${lensesFailedSentence(w, 'the findings come from the generalist alone.')}`;
            }
            return `Ultra review: on ${publishableModelName(w.modelName)}, ${lensesFailedSentence(w, "that model's findings come from its generalist alone.")}`;
        });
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

function unionOf(a: string[] | undefined, b: string[] | undefined): string[] {
    return [...new Set([...(a ?? []), ...(b ?? [])])];
}

/**
 * Fold duplicate warnings across the per-agent fan-out. Without this the
 * end-review comment would render the same `PROMPT_COMPACTED` notice 4
 * times (bug + security + performance + kody-rules).
 *
 * Kody Rules partial reviews also group by reason so a missed deadline
 * and a failed shard remain distinguishable. Within a group,
 * `detail` strings are deduped and comma-joined, and `agentName` is
 * cleared because the warning is no longer agent-specific.
 *
 * Order is preserved by first occurrence so the user sees them in the
 * order strategies fired.
 */
export function dedupReviewWarnings(
    warnings: ReviewWarning[],
): ReviewWarning[] {
    if (warnings.length === 0) return [];

    const byKey = new Map<string, ReviewWarning>();
    const detailsByKey = new Map<string, string[]>();

    for (const w of warnings) {
        // Kept apart by reason: a partial review's missed deadline and failed
        // shard, and rules skipped for different causes, each say something
        // different to the team.
        const group =
            w.kind === 'KODY_RULES_PARTIAL' ||
            w.kind === 'RULE_CONTEXT_UNAVAILABLE'
                ? `${w.kind}::${w.reason}`
                : w.kind;
        const key = `${group}::${w.modelName}::${w.contextWindowTokens}`;
        const existing = byKey.get(key);
        if (!existing) {
            byKey.set(key, {
                ...w,
                ...(w.ruleTitles ? { ruleTitles: [...w.ruleTitles] } : {}),
                ...(w.ruleSkippedFiles
                    ? { ruleSkippedFiles: { ...w.ruleSkippedFiles } }
                    : {}),
            });
            if (w.detail) detailsByKey.set(key, [w.detail]);
            if (w.kind === 'HEAVY_LENSES_FAILED') {
                const entry = byKey.get(key)!;
                entry.lensesFailed = [...(w.lensesFailed ?? [])];
                entry.lensesRan = [...(w.lensesRan ?? [])];
            }
            continue;
        }
        // Merging a second occurrence: warning is no longer agent-specific.
        existing.agentName = undefined;
        if (w.kind === 'HEAVY_LENSES_FAILED') {
            existing.lensesFailed = unionOf(
                existing.lensesFailed,
                w.lensesFailed,
            );
            existing.lensesRan = unionOf(existing.lensesRan, w.lensesRan);
            continue;
        }
        if (w.detail) {
            const seen = detailsByKey.get(key) ?? [];
            if (!seen.includes(w.detail)) {
                seen.push(w.detail);
                detailsByKey.set(key, seen);
            }
        }
        // A rule one emitter could not evaluate anywhere stays "not
        // evaluated" once merged, whatever another emitter judged.
        if (w.ruleTitles?.length || w.ruleSkippedFiles) {
            const everywhere = (x: ReviewWarning) =>
                (x.ruleTitles ?? []).filter(
                    (t) => !Object.hasOwn(x.ruleSkippedFiles ?? {}, t),
                );
            const merged = {
                ...w.ruleSkippedFiles,
                ...existing.ruleSkippedFiles,
            };
            for (const title of [...everywhere(existing), ...everywhere(w)]) {
                delete merged[title];
            }
            if (Object.keys(merged).length) existing.ruleSkippedFiles = merged;
            else delete existing.ruleSkippedFiles;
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
        if (entry.kind === 'HEAVY_LENSES_FAILED') {
            entry.detail = heavyLensesDetail(
                entry.modelName,
                entry.lensesFailed ?? [],
                entry.lensesRan ?? [],
            );
            continue;
        }
        const details = detailsByKey.get(key);
        if (details && details.length > 0) {
            entry.detail = details.join(', ');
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
    /** Why the repository could not be looked at (#2947). */
    cause?: RepoLookupCause;
    /** Rules of `skippedRuleTitles` judged on other files: the files they
     *  were not evaluated on, of how many they applied to. */
    partialRules?: Record<string, { files: string[]; of: number }>;
    modelName: string;
    agentName?: string;
}): ReviewWarning {
    const ruleSkippedFiles = Object.fromEntries(
        Object.entries(params.partialRules ?? {}).map(([title, p]) => [
            title,
            {
                skipped: p.files.length,
                of: p.of,
                files: p.files.slice(0, STORED_FILES_PER_RULE),
            },
        ]),
    );
    const titles = params.skippedRuleTitles
        .map((title) => {
            const partial = Object.hasOwn(ruleSkippedFiles, title)
                ? ruleSkippedFiles[title]
                : undefined;
            return partial
                ? `${title} (not evaluated on ${partial.skipped} of ${partial.of} files: ${fileList(partial.files, partial.skipped)})`
                : title;
        })
        .join(', ');
    const why = params.cause
        ? RULE_CONTEXT_CAUSE_WORDS[params.cause]
        : 'the repository context they need could not be retrieved';
    return {
        kind: 'RULE_CONTEXT_UNAVAILABLE',
        reason: params.cause ?? 'lookup_unavailable',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: `${params.skippedRuleTitles.length} Kody Rule(s) were not evaluated because ${why}: ${titles}`,
        ruleTitles: [...params.skippedRuleTitles],
        ...(Object.keys(ruleSkippedFiles).length ? { ruleSkippedFiles } : {}),
        agentName: params.agentName,
    };
}

export interface RuleSkippedFiles {
    skipped: number;
    of: number;
    files: string[];
}

/** Files kept on a warning per rule; the count says how many there were. */
const STORED_FILES_PER_RULE = 20;
/** Files named in a warning's `detail` per rule. */
const DETAIL_FILES_PER_RULE = 5;

function fileList(files: string[], total: number): string {
    const shown = files.slice(0, DETAIL_FILES_PER_RULE);
    const more = total - shown.length;
    return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}

/**
 * Build the record of Kody Rules that look up symbol references and were
 * judged on the diff alone, where the change named no definition to search
 * the repository for (#2947). The rules were judged, so this stays off the
 * pull request; the app shows it so "why did this rule miss that?" has an
 * answer.
 */
export function buildRuleJudgedOnDiffWarning(params: {
    rules: Array<{ title: string; files: string[]; of: number }>;
    modelName: string;
    agentName?: string;
}): ReviewWarning {
    const rules = params.rules
        .map(
            (r) =>
                `${r.title} (${r.files.length} of ${r.of} files: ${fileList(r.files, r.files.length)})`,
        )
        .join(', ');
    return {
        kind: 'RULE_JUDGED_ON_DIFF',
        reason: 'no_symbol_to_search',
        contextWindowTokens: 0,
        modelName: params.modelName,
        detail: `${params.rules.length} Kody Rule(s) that look up symbol references were judged on the diff alone where the change names no definition to search for: ${rules}`,
        ruleTitles: params.rules.map((r) => r.title),
        agentName: params.agentName,
    };
}

/** Why rules that needed the repository were not judged, in a team's words. */
export const RULE_CONTEXT_CAUSE_WORDS: Record<RepoLookupCause, string> = {
    git_host_blocked: "the Git host refused Kodus's network",
    repository_access:
        "the Git host refused Kodus's credentials for this repository",
    sandbox_unavailable:
        'no copy of the repository could be prepared for this review',
    lookup_failed: 'reading the repository failed during this review',
};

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
