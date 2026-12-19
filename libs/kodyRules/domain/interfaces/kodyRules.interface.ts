import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import z from 'zod';

import type { IKodyRuleConversationSource } from './kody-rule-conversation-source';

export type { IKodyRuleConversationSource } from './kody-rule-conversation-source';

export { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';

export interface FindMemoriesFilters {
    repositoryId?: string;
    directoryId?: string;
    path?: string;
    keywords?: string[];
    limit?: number;
}

export interface FindMemoriesResult {
    uuid?: string;
    title: string;
    rule: string;
    repositoryId: string;
    directoryId?: string;
    path?: string;
    createdAt?: string;
    link: string;
}

export enum KodyRuleProcessingStatus {
    PENDING = 'pending',
    PROCESSING = 'processing',
    COMPLETED = 'completed',
    FAILED = 'failed',
}

export interface IKodyRuleReferenceSyncError {
    readonly fileName: string;
    readonly message: string;
    readonly errorType:
        | 'not_found'
        | 'invalid_path'
        | 'fetch_error'
        | 'file_too_large'
        | 'parsing_error';
    readonly attemptedPaths?: string[];
    readonly timestamp: Date;
}

export interface IKodyRules {
    uuid?: string;
    organizationId: string;
    rules: Partial<IKodyRule>[];
    createdAt?: Date;
    updatedAt?: Date;
}

/**
 * The few fields a picker needs to list a rule and link to it: no rule body,
 * no examples, no detector. An org with thousands of rules ships kilobytes
 * here instead of megabytes (see `findRulesIndex`).
 */
export interface IKodyRuleIndexEntry {
    uuid: string;
    title: string;
    repositoryId: string;
    directoryId?: string;
    type?: KodyRulesType;
    status: KodyRulesStatus;
    /** Read to decide who sees the rule; not returned to callers. */
    centralizedConfig?: Pick<
        IKodyRuleCentralizedConfig,
        'connectionScoped' | 'sourceConnectionId'
    > | null;
}

export type KodyRuleAutoPauseState = 'ignored' | 'noisy' | 'unused';

export interface IKodyRuleAutoPause {
    state: KodyRuleAutoPauseState;
    pausedAt: Date;
    /** Usage window the decision was taken on. */
    windowStart: Date;
    windowEnd: Date;
    triggers: number;
    implemented: number;
    /** implemented / triggers, 0..1. */
    rate: number;
    thumbsUp: number;
    thumbsDown: number;
    /** `unused` only: the rule's activity stamps when it was paused. */
    lastEvaluatedAt?: Date | null;
    lastFiredAt?: Date | null;
    /** When the weekly digest listed this pause; `null` until then. */
    digestedAt: Date | null;
}

/**
 * One automatic pause, in the `kodyRuleAutoPauses` history. Kept after the
 * rule is resumed or deleted; `resumedAt`/`resumedBy` stay `null` while the
 * pause lasts.
 */
export interface IKodyRuleAutoPauseRecord extends Omit<
    IKodyRuleAutoPause,
    'digestedAt'
> {
    organizationId: string;
    ruleId: string;
    /** The rule as it was when paused. */
    ruleTitle: string;
    /** `global` for a global rule. */
    repositoryId: string;
    directoryId: string | null;
    origin: KodyRulesOrigin | null;
    resumedAt: Date | null;
    resumedBy: { userId: string; userEmail: string } | null;
}

export interface IKodyRule {
    uuid?: string;
    title: string;
    rule: string;
    path?: string;
    sourcePath?: string;
    centralizedConfig?: IKodyRuleCentralizedConfig;
    sourceAnchor?: string;
    status: KodyRulesStatus;
    severity: string;
    label?: string;
    type?: KodyRulesType;
    extendedContext?: IKodyRulesExtendedContext;
    examples?: IKodyRulesExample[];
    /**
     * T0 compiled detector (issue #1449). When present, this rule is mechanical
     * and is checked at review time by running this pattern over added lines —
     * no LLM. Compiled once at authoring by the detector compiler and validated
     * by its gate; absent when the rule is semantic (judged by the LLM). Stored
     * inline on the embedded rule (the Mongo `rules` array is Mixed, so no
     * schema migration is needed).
     */
    detector?: IKodyRuleDetector;
    /**
     * Structured validation summary for LONG rules (> 1000 chars), generated
     * once by an LLM ("WHAT TO VALIDATE / HOW TO VALIDATE" bullets) and reused
     * on every review — measured to nearly double occurrence-recall on terse
     * models without regressing strong ones (#1567).
     *
     * Consumed EXCLUSIVELY by the code-review path (the shard prompt swaps
     * `rule` for `summary.content` when `sourceHash` matches the current rule
     * text). UI, sync and export always use the full `rule`. A stale summary
     * (hash mismatch after an edit some write path missed) is ignored and
     * logged, never used. Stored inline on the embedded rule (the Mongo
     * `rules` array is a plain Array, so no schema migration is needed).
     */
    summary?: IKodyRuleSummary;
    /**
     * Atomic decomposition (see IKodyRuleAtoms). Review-path only, like
     * `summary`; stored inline on the embedded rule (plain Array in Mongo,
     * no migration).
     */
    atoms?: IKodyRuleAtoms;
    /**
     * Identity of the review-time JUDGMENT UNIT this object is, when it is one
     * atom of a longer rule: the atom's persisted id (`<uuid>-atom-<n>`), set by
     * `KodyRuleSummaryService.expandForReview` at review time and never stored.
     *
     * `uuid` deliberately stays the PARENT's on an expanded unit (citations,
     * severity and path/scope routing must resolve to the customer's rule), so
     * anything keyed per unit (detector hits, candidate lines) has to use this
     * instead. Keyed by `uuid`, the atoms of one rule merge: a line one atom's
     * detector flagged becomes a candidate for its siblings, and an atom whose
     * own detector fired nowhere is judged anyway.
     */
    reviewUnitId?: string;
    /**
     * The parent rule's own title, kept on an atom unit whose `title` is the
     * atom's. The atoms of one rule share a `uuid`, so a title lookup keyed by
     * `uuid` ends up naming an earlier finding after whichever atom happened to
     * be last; this is the name to fall back to.
     */
    parentTitle?: string;
    /**
     * What this rule must SEE to be judged honestly (issue #1826). Absent means
     * `diff-only`, i.e. today's behavior — every rule judged against one file's
     * hunks and about three lines of context. Inferred once at save by the same
     * compile call that decides the detector, or set by the author; stored
     * inline on the embedded rule, like `detector`, `summary` and `atoms`.
     */
    contextNeed?: IKodyRuleContextNeed;
    /**
     * The file kinds this rule's own text scopes it to (issue #1826).
     *
     * Distinct from `path`, which the AUTHOR writes as a glob, and from
     * `scope`, which says file-level vs PR-level. This is the language scope
     * the rule states in prose — "Ruby does not require semicolons", "in our
     * migrations", "in React components" — inferred once at save by the same
     * compile call that decides the detector, or set by the author.
     *
     * Why it lives on the RULE and not inside `detector.extensions`, where
     * #1831 first put it: a detector exists only for MECHANICAL rules. Measured
     * on the fleet, that is 816 of 10.918 active rules (7,5%) — so as long as
     * the scope lived in the detector plan, the other 92,5% had nowhere to
     * record it and the semantic judge sharded every rule against every file
     * regardless of what the rule said about itself. `detector.extensions`
     * stays as the mechanical router's copy; both narrow through the same
     * `extensionScopeAppliesToFile` predicate.
     */
    fileScope?: IKodyRuleFileScope;
    /**
     * Record that the detector compiler already ran on this exact rule text and
     * examples. Purely a cost gate — it changes no review behavior.
     *
     * Without it the nightly sweep asked "does this rule have a detector?" to
     * decide what to compile, and a DECLINED rule never gets one: 92,5% of the
     * fleet was therefore recompiled every night forever, on the customer's own
     * BYOK key, to reach the same verdict. See `ruleCompileHash`.
     */
    compileAttempt?: IKodyRuleCompileAttempt;
    repositoryId: string;
    /**
     * For rules synced into the global scope (`repositoryId="global"`,
     * `origin=GLOBAL_REPO_FILE_SYNC`), the id of the source repository the file
     * was imported from. Undefined for every other kind of rule. Required to
     * (a) route incremental updates from that repo's merged PRs, (b) soft-delete
     * only this repo's global rules when it's removed as a source (never touching
     * user-authored global rules), and (c) key the upsert as
     * (`"global"`, `sourceRepositoryId`, `sourcePath`) so two source repos with
     * the same file path (e.g. `CLAUDE.md`) don't collide.
     */
    sourceRepositoryId?: string;
    /**
     * Git blob SHA of the source file at the last successful sync. Enables the
     * cheap short-circuit on manual resync: skip re-converting files whose SHA
     * is unchanged. Populated by the global sync flow.
     */
    lastContentHash?: string;
    origin?: KodyRulesOrigin;
    /**
     * The PR comment that asked Kody to write this rule or memory, and who
     * wrote it. Set only when Kody wrote it from a PR conversation.
     */
    conversationSource?: IKodyRuleConversationSource;
    createdAt?: Date;
    updatedAt?: Date;
    reason?: string | null;
    scope?: KodyRulesScope;
    directoryId?: string;
    inheritance?: IKodyRulesInheritance;
    contextReferenceId?: string;
    requestType?: KodyRuleRequestType;
    targetRuleUuid?: string;
    resolvedAt?: Date;
    resolvedBy?: string;
    /**
     * @deprecated Marked rules whose source file carried `@kody-sync`. The
     * marker no longer does anything (Kody rule files always sync,
     * coding-agent files never convert), the sync no longer writes it, and the
     * agent-file freeze migration cleared it. Kept so old documents parse.
     */
    pinnedSync?: boolean;
    /**
     * Set when this rule was auto-paused at creation/reactivation time
     * because activating it would have exceeded the free plan's active-rule
     * quota (`KodyRulesService.resolveStatusWithinPlanLimit`). Distinguishes a
     * plan-limit lock from a rule the user paused themselves — the web UI
     * renders these as "Locked" with an upgrade CTA instead of a plain
     * pause toggle. Cleared whenever the rule transitions to `ACTIVE`
     * (`KodyRulesService.createOrUpdate` clears it once the org is back
     * under quota or the plan changes).
     *
     * NOTE: This flag is persisted at write time and is stale-safe on reads
     * — the review pipeline (`codeBaseConfig.service.ts`) normalizes
     * `PAUSED + lockedByPlan` back to `ACTIVE` when `shouldLimitResources`
     * is false (i.e., the org is on a paid plan). See #1626.
     */
    lockedByPlan?: boolean;
    /**
     * Set by the repository sync when this rule's `.kody/rules` file stopped
     * parsing as a rule template (no frontmatter with a title and a body).
     * The rule keeps its last text and status; the Kody Rules page asks the
     * team to fix the file. Cleared (`null`) when the file parses again.
     */
    sourceFileIssue?: KodyRuleSourceFileIssue | null;
    /**
     * Set when the rule-health cron paused this rule
     * (`kodyRulesAutoPauseEnabled`): Cockpit labelled it ignored or noisy, or
     * it flagged nothing for 30 days though reviews still sent it (`unused`).
     * Carries the numbers shown to admins as the reason. Cleared (`null`) on
     * resume, when it moves to `lastAutoPause` so the weekly digest can still
     * list it.
     */
    autoPause?: IKodyRuleAutoPause | null;
    lastAutoPause?: IKodyRuleAutoPause | null;
    /**
     * Last transition into ACTIVE from any other status. The auto-pause cron
     * only judges usage after it, so a resumed rule isn't re-paused on the
     * same history that paused it.
     */
    resumedAt?: Date | null;
    /**
     * Stamped by the Kody Rules agent, at most once a day. `lastEvaluatedAt`:
     * the rule was sent to the model in a review that answered.
     * `lastFiredAt`: the model reported a violation of it.
     * `activityTrackedSince`: the first stamp; the unused auto-pause never
     * counts silence from before it.
     */
    lastEvaluatedAt?: Date | null;
    lastFiredAt?: Date | null;
    activityTrackedSince?: Date | null;
}

/** Rule uuids one review sent to the model, and those it found violated. */
export interface KodyRuleActivity {
    evaluated: string[];
    fired: string[];
}

/**
 * A rule's activity stamps are rewritten at most this often, so each can trail
 * the latest review that would have moved it by up to this much.
 */
export const RULE_ACTIVITY_STAMP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type KodyRuleSourceFileIssue = 'not_a_rule_template';

export interface IKodyRuleCentralizedConfig {
    path: string;
    status: KodyRuleCentralizedStatus;
    /** The centralized config repository the rule was synced from. */
    sourceRepositoryId?: string;
    /** `PLATFORM|host` of the server holding that repository. */
    sourceServerKey?: string;
    /** The Git connection whose own config the rule came from. */
    sourceConnectionId?: string;
    /**
     * Synced from a Git connection's own centralized config: a global rule
     * applies only to that connection's repositories.
     */
    connectionScoped?: boolean;
}

export interface IKodyRuleMemory extends Omit<
    IKodyRule,
    | 'type'
    | 'severity'
    | 'scope'
    | 'examples'
    | 'inheritance'
    | 'contextReferenceId'
    | 'extendedContext'
    | 'sourceAnchor'
> {
    type: KodyRulesType.MEMORY;
}

export interface IKodyRulesExtendedContext {
    todo: string;
}

export interface IKodyRulesExample {
    snippet: string;
    isCorrect: boolean;
}

/**
 * The context a rule needs beyond the diff to be judged (issue #1826).
 *
 * Rules whose truth lives outside the hunk either fire wrongly ("this import is
 * unused" when it is used twenty lines below) or cannot fire at all ("every new
 * endpoint has a test"). Declaring the need is what lets the pipeline retrieve
 * exactly that slice — and, when it cannot, skip the rule instead of judging it
 * blind.
 *
 * `diff-only` is the safe direction and the default: an over-declared need
 * means the customer's rule stops being judged on a sandbox-less review.
 */
export type KodyRuleContextNeed =
    | 'diff-only'
    /**
     * The rest of THIS file. The issue's own table calls this the majority
     * case: "is this import used later", "is this function too long", "does
     * every class here have a docstring", "is this block already written above".
     * None of them can be judged from a hunk, and only the first leaves an
     * assertion a grep could refute afterwards — so for the rest, seeing the
     * scope is the only thing that works.
     *
     * It was tried once as an unconditional whole-file attachment on every
     * shard instead of a declared need, and measured worse on every axis:
     * -14pp recall (untouched code invites comments on untouched code),
     * +85.4% input tokens on every shard including the ones that never needed
     * it, and 94.2% of changed bytes never delivered anyway because a file over
     * the budget was dropped whole. Declared and sliced, the cost lands only on
     * the rules that asked and a large file degrades to its enclosing scope
     * instead of to nothing.
     */
    | 'full-file'
    | 'symbol-references'
    | 'sibling-file'
    | 'cited-file';

export interface IKodyRuleContextNeed {
    need: KodyRuleContextNeed;
    /** sha256 of the exact `rule` text the inference was made from. */
    sourceHash: string;
    /**
     * Who decided. An `author` value is never overwritten by inference — the
     * rule's owner outranks the compiler's guess about their own rule.
     */
    source: 'compiler' | 'author';
    inferredAt: Date;
    /** Model id that inferred it. Absent for an author-set value. */
    model?: string;
}

/**
 * A rule's inferred language scope (see `IKodyRule.fileScope`). Same envelope
 * as `IKodyRuleContextNeed` — hash-gated against the rule text, and an author
 * value the compiler never overwrites — because it is inferred by the same
 * call, from the same text, and must go stale on the same edit.
 */
export interface IKodyRuleFileScope {
    /**
     * Lowercase, dot-prefixed suffixes: ['.rb', '.rake', '.erb'], and compound
     * kinds like '.blade.php' or '.spec.ts'. Matched by SUFFIX, so '.ts'
     * covers 'a.spec.ts' while '.spec.ts' covers only the spec files.
     *
     * Never empty: an empty list would be indistinguishable from "scoped to
     * nothing", so a rule that is genuinely language-agnostic ("no hardcoded
     * credentials") carries NO `fileScope` at all.
     */
    extensions: string[];
    /** sha256 of the exact `rule` text the inference was made from. */
    sourceHash: string;
    /**
     * Who decided. An `author` value is never overwritten by inference — the
     * rule's owner outranks the compiler's guess about their own rule.
     */
    source: 'compiler' | 'author';
    inferredAt: Date;
    /** Model id that inferred it. Absent for an author-set value. */
    model?: string;
}

export type KodyRuleCompileInput = Partial<
    Pick<IKodyRule, 'title' | 'rule' | 'examples'>
>;

/**
 * A record that the compiler RAN, independent of what it concluded.
 *
 * Deliberately not merged into `detector`: the whole point is to remember the
 * attempt on the rules that got no detector, which is most of them. And
 * deliberately not merged into `fileScope` or `contextNeed` either — those
 * record a RESULT and are absent when the result is "nothing", so neither can
 * distinguish "never asked" from "asked, answer was none".
 */
export interface IKodyRuleCompileAttempt {
    /** `ruleCompileHash` of the rule text + examples this attempt ran on. */
    sourceHash: string;
    attemptedAt: Date;
    /**
     * What the gate concluded. `declined` is the normal outcome and is exactly
     * the case the marker exists for; an ERRORED attempt is never recorded, so
     * a transport failure cannot freeze a rule out of ever being compiled.
     */
    outcome: 'compiled' | 'declined';
    /** Why, when declined — the same vocabulary `CompileResult` reports. */
    declineReason?: string;
    /**
     * Which decision settled the cosmetic question: the local gate, or the
     * model when asked for an explicit verdict (on a decline or a compile).
     * Older attempts lack this field.
     */
    cosmeticSource?: 'gate' | 'model';
    /** Model marker that ran it ('byok' | 'system'). */
    model?: string;
}

export interface IKodyRuleSummary {
    /** "WHAT TO VALIDATE / HOW TO VALIDATE" bullets, English, plain text. */
    content: string;
    /** sha256 of the exact `rule` text the summary was generated from. */
    sourceHash: string;
    generatedAt: Date;
    /** Model id that generated it (BYOK main or managed default). */
    model: string;
}

/**
 * One atomic requirement decomposed from a LONG compound rule. Atoms are the
 * review-time unit of judgment: each is fed to the shard judge as its own
 * numbered item (or, when `detector` compiled, checked by the T0 regex sweep
 * with zero LLM). Suggestions always map back to the PARENT rule's uuid — the
 * customer only ever sees their own rule cited.
 */
export interface IKodyRuleAtom {
    /** Stable id: `${parentUuid}-atom-${n}`. */
    id: string;
    /** Short imperative label for the single condition. */
    title: string;
    /** One-condition "WHAT / HOW" validation spec, English. */
    spec: string;
    /** Atom-specific bad/good snippets — also the compile gate's material. */
    examples?: IKodyRulesExample[];
    /** Present when the atom compiled into a T0 regex (deterministic path). */
    detector?: IKodyRuleDetector;
    /** Audit: why the compiler kept this atom on the LLM path. */
    declineReason?: string;
}

/**
 * Atomic decomposition of a long rule (> threshold), generated once and
 * reused on every review. Replaces `summary` as the primary review-time
 * artifact when present and fresh; `summary` remains the fallback.
 * Validated on the Rails convention analog eval (2 reps/model, deliverable
 * recall): glm 76%→92%, gpt-5.4-mini 79%→84%, kimi flat — and the compound
 * -rule blind spots (requirements buried among ~18 siblings) broke.
 */
export interface IKodyRuleAtoms {
    items: IKodyRuleAtom[];
    /**
     * sha256 over `rule` text AND serialized `examples`: examples gate the
     * atom detectors, so an example edit must invalidate the decomposition
     * (unlike `summary.sourceHash`, which covers the rule text only).
     */
    sourceHash: string;
    generatedAt: Date;
    model: string;
}

/**
 * A compiled, deterministic detector for a mechanical rule (T0, issue #1449).
 * Currently a single regex applied to added-line CONTENT; the multi-clause DSL
 * (any/all/unless/ast) is a later extension of this shape.
 */
export interface IKodyRuleDetector {
    type: 'regex';
    /** JS-compatible regex source (no slashes). */
    pattern: string;
    flags?: string;
    /** model that compiled it (audit / recompile). */
    compiledBy?: string;
    /** short rationale from the compiler. */
    reason?: string;
    /**
     * File extensions the rule's OWN TEXT scopes it to, lowercase and
     * dot-prefixed (e.g. ['.rb', '.erb']). Emitted by the compiler when the
     * rule names a language, absent when the rule is language-agnostic.
     *
     * Why (issue #1831): a regex has no notion of language, so a Ruby-only
     * rule ("Ruby does not require semicolons") compiled to `;\s*$` matched
     * every JS/SCSS/YAML line in the PR — 93.6% of its hits on a real
     * polyglot corpus were on files the rule does not even apply to. This is
     * a COST filter, not the safety net: a candidate outside these extensions
     * is dropped before it costs an LLM call. The safety net is that no
     * candidate is published without the judge confirming it.
     *
     * Absent/empty = no extension filter (unchanged behavior).
     */
    extensions?: string[];
}

export interface IKodyRulesInheritance {
    inheritable: boolean;
    exclude: string[];
    include: string[];
}

export interface IKodyRuleExternalReference {
    readonly filePath: string;
    readonly originalText?: string; // Texto original da referência (ex: "@file:README.md")
    readonly lineRange?: {
        start: number;
        end: number;
    };
    readonly description?: string;
    readonly repositoryName?: string;
    readonly lastContentHash?: string; // Hash do conteúdo do arquivo
    readonly lastValidatedAt?: Date;
    readonly estimatedTokens?: number;
    readonly lastFetchError?: {
        readonly message: string;
        readonly errorType: string;
        readonly timestamp: Date;
    };
}

/** Where a Kody Rule or Memory came from. */
export enum KodyRulesOrigin {
    MANUAL = 'manual',
    LIBRARY = 'library',
    PAST_REVIEWS = 'past_reviews',
    REPO_FILE_SYNC = 'repo_file_sync',
    /**
     * Global Kody Rule imported by syncing rule files from a repository the user
     * selected as a global-rules source (distinct from the per-repo
     * `REPO_FILE_SYNC`). Stored under `repositoryId="global"` alongside
     * user-authored global rules and the onboarding fast-sync scratch, so this
     * origin (together with `sourceRepositoryId`) is what distinguishes these
     * rules for filtering, cleanup on deselect, and the UI badge.
     */
    GLOBAL_REPO_FILE_SYNC = 'global_repo_file_sync',
    ONBOARDING_REPO_ANALYSIS = 'onboarding_repo_analysis',
    MCP_AGENT = 'mcp_agent',
    CLI = 'cli',
}

export enum KodyRulesStatus {
    ACTIVE = 'active',
    REJECTED = 'rejected',
    PENDING = 'pending',
    APPLIED = 'applied',
    DELETED = 'deleted',
    /**
     * Soft-disable: rule remains in the user's list (and in audit history)
     * but is not enforced by the code review pipeline. Used by the IDE
     * auto-sync toggle-off "Pause enforcement" action so users can disable
     * imported rules without losing them, and resume them later.
     *
     * Filters that gate enforcement (e.g. `KodyRulesValidationService.filterKodyRules`)
     * MUST treat `PAUSED` the same as non-`ACTIVE` and skip the rule.
     * Filters that gate visibility (e.g. listing the user's rules) MUST
     * keep `PAUSED` rules so the UI can surface them and let the user
     * resume.
     */
    PAUSED = 'paused',
}

export enum KodyRuleCentralizedStatus {
    SYNCED = 'synced',
    PENDING_ADD = 'pending_add',
    PENDING_EDIT = 'pending_edit',
    PENDING_DELETE = 'pending_delete',
}

export enum KodyRulesScope {
    PULL_REQUEST = 'pull-request',
    FILE = 'file',
}

export enum KodyRulesType {
    STANDARD = 'standard',
    MEMORY = 'memory',
}

// A pending request to add a new rule/memory (CREATE) or to change an existing
// one (UPDATE, carrying `targetRuleUuid`). Applies to both rules and memories.
export enum KodyRuleRequestType {
    CREATE = 'create',
    UPDATE = 'update',
}

/**
 * Resolves the effective SeverityLevel for a Kody Rule.
 * Reads `severity` (the only source of truth); defaults to HIGH when missing
 * or set to an unrecognized value.
 */
export function resolveKodyRuleSeverityLevel(
    rule: Partial<IKodyRule>,
): SeverityLevel {
    switch ((rule.severity || '').toLowerCase()) {
        case SeverityLevel.CRITICAL:
            return SeverityLevel.CRITICAL;
        case SeverityLevel.HIGH:
            return SeverityLevel.HIGH;
        case SeverityLevel.MEDIUM:
            return SeverityLevel.MEDIUM;
        case SeverityLevel.LOW:
            return SeverityLevel.LOW;
        default:
            return SeverityLevel.HIGH;
    }
}

export const kodyRulesTypeSchema = z.enum([...Object.values(KodyRulesType)] as [
    KodyRulesType,
    ...KodyRulesType[],
]);

export const kodyRulesExtendedContextSchema = z.object({
    todo: z.string(),
});

export const kodyRulesExampleSchema = z.object({
    snippet: z.string(),
    isCorrect: z.boolean(),
});

export const kodyRulesInheritanceSchema = z.object({
    inheritable: z.boolean(),
    exclude: z.array(z.string()),
    include: z.array(z.string()),
});

export const kodyRuleExternalReferenceSchema = z.object({
    filePath: z.string(),
    originalText: z.string().optional(),
    lineRange: z
        .object({
            start: z.number(),
            end: z.number(),
        })
        .optional(),
    description: z.string().optional(),
    repositoryName: z.string().optional(),
    lastContentHash: z.string().optional(),
    lastValidatedAt: z.date().optional(),
    estimatedTokens: z.number().optional(),
    lastFetchError: z
        .object({
            message: z.string(),
            errorType: z.string(),
            timestamp: z.date(),
        })
        .optional(),
});

export const kodyRuleReferenceSyncErrorSchema = z.object({
    fileName: z.string(),
    message: z.string(),
    errorType: z.enum([
        'not_found',
        'invalid_path',
        'fetch_error',
        'file_too_large',
        'parsing_error',
    ]),
    attemptedPaths: z.array(z.string()).optional(),
    timestamp: z.date(),
});

const kodyRulesOriginSchema = z.enum([...Object.values(KodyRulesOrigin)] as [
    KodyRulesOrigin,
    ...KodyRulesOrigin[],
]);

const kodyRulesStatusSchema = z.enum([...Object.values(KodyRulesStatus)] as [
    KodyRulesStatus,
    ...KodyRulesStatus[],
]);

const kodyRuleCentralizedStatusSchema = z.enum([
    ...Object.values(KodyRuleCentralizedStatus),
] as [KodyRuleCentralizedStatus, ...KodyRuleCentralizedStatus[]]);

const kodyRulesScopeSchema = z.enum([...Object.values(KodyRulesScope)] as [
    KodyRulesScope,
    ...KodyRulesScope[],
]);

const kodyRuleRequestTypeSchema = z.enum([
    ...Object.values(KodyRuleRequestType),
] as [KodyRuleRequestType, ...KodyRuleRequestType[]]);

export const kodyRuleSchema = z.object({
    uuid: z.string().optional(),
    title: z.string(),
    rule: z.string(),
    path: z.string().optional(),
    sourcePath: z.string().optional(),
    centralizedConfig: z
        .object({
            path: z.string(),
            status: kodyRuleCentralizedStatusSchema,
        })
        .optional(),
    sourceAnchor: z.string().optional(),
    status: kodyRulesStatusSchema,
    severity: z.string(),
    label: z.string().optional(),
    type: kodyRulesTypeSchema.optional(),
    extendedContext: kodyRulesExtendedContextSchema.optional(),
    examples: z.array(kodyRulesExampleSchema).optional(),
    repositoryId: z.string(),
    sourceRepositoryId: z.string().optional(),
    lastContentHash: z.string().optional(),
    origin: kodyRulesOriginSchema.optional(),
    createdAt: z.date().optional(),
    updatedAt: z.date().optional(),
    reason: z.string().nullable().optional(),
    scope: kodyRulesScopeSchema.optional(),
    inheritance: kodyRulesInheritanceSchema.optional(),
    directoryId: z.string().optional(),
    contextReferenceId: z.string().optional(),
    requestType: kodyRuleRequestTypeSchema.optional(),
    targetRuleUuid: z.string().optional(),
    resolvedAt: z.date().optional(),
    resolvedBy: z.string().optional(),
    pinnedSync: z.boolean().optional(),
});
