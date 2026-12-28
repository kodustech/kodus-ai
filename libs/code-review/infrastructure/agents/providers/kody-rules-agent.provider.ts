import pLimit from 'p-limit';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { LLM } from '@libs/llm/llm';
import { timeSync } from '@libs/core/infrastructure/activity/time-sync';
import { LLM_ENVELOPE_TAG } from '@libs/llm/log-tags';
import { RateLimitPausedClock } from '@libs/llm/rate-limit-window';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import { ObservabilityService } from '@libs/core/log/observability.service';
import { createLogger } from '@libs/core/log/logger';
import { DocumentationSearchExaService } from '@libs/code-review/infrastructure/adapters/services/documentation-search-exa.service';
import { ByokErrorCounter } from '@libs/notifications/application/byok-error-counter.service';
import { fileMatchesRulePath } from '@libs/common/utils/kody-rules/file-patterns';
import { LLM_TASK } from '@libs/llm/byok-config';
import { BaseCodeReviewAgentProvider } from '@libs/code-review/infrastructure/agents/providers/base-code-review-agent.provider';
import { resolveReviewAgentModel } from '@libs/code-review/infrastructure/agents/collaborators/model-factory';
import { mapAgentFindings } from '@libs/code-review/infrastructure/agents/collaborators/finding-mapper';
import { runAgentWithTrace } from '@libs/code-review/infrastructure/agents/collaborators/review-observability';
import {
    judgeKodyRulesSharded,
    ruleAppliesToFile,
    ruleIsJudgedOnFile,
    SHARD_CONCURRENCY_DEFAULT,
    FILE_CONTENT_MAX_LINES,
    FILE_CONTENT_BUDGET_CHARS,
    findUnresolvedReferenceRules,
    buildShardViolationsWireSchema,
    type ShardReplyReshape,
    type RunJudge,
    type RawShardViolation,
    type ShardViolation,
} from '@libs/code-review/infrastructure/agents/collaborators/kody-rules-sharded.judge';
import { resolveLanguageLabel } from '@libs/code-review/infrastructure/agents/prompts/prompt-builder';
import {
    collectLoadedReferences,
    loadRuleSourceReferences,
    mergeRuleReferences,
    type RuleReferenceIndex,
} from '@libs/code-review/infrastructure/agents/collaborators/kody-rules-references';
import { ExternalReferenceLoaderService } from '@libs/kodyRules/infrastructure/adapters/services/externalReferenceLoader.service';
import {
    IKodyRulesService,
    KODY_RULES_SERVICE_TOKEN,
} from '@libs/kodyRules/domain/contracts/kodyRules.service.contract';
import { buildDetectorCandidates } from '@libs/code-review/infrastructure/agents/collaborators/kody-rules-detector.compiler';
import { reviewUnitKey } from '@libs/common/utils/kody-rules/review-unit';
import { checkClaims } from '@libs/code-review/infrastructure/agents/collaborators/claim-checker';
import {
    EVIDENCE_WALL_MS,
    kodyRuleEvidenceVerifier,
    ruleForCandidate,
} from '@libs/code-review/infrastructure/agents/collaborators/kody-rule-evidence';
import {
    buildRepoLookup,
    type RepoLookupCause,
} from '@libs/code-review/infrastructure/agents/collaborators/repo-lookup';
import {
    needOf,
    retrieveForShard,
    type RetrievedSlice,
} from '@libs/code-review/infrastructure/agents/collaborators/rule-context.retriever';
import {
    AgentDegradedError,
    buildKodyRulesPartialWarning,
    buildPathMismatchWarning,
    buildRuleContextUnavailableWarning,
    buildRuleJudgedOnDiffWarning,
    RULE_CONTEXT_CAUSE_WORDS,
    type ReviewWarning,
} from '@libs/code-review/infrastructure/agents/engine/review-warnings';
import {
    ReviewAgentIdentity,
    ReviewAgentInput,
    ReviewAgentOutput,
} from '@libs/code-review/infrastructure/agents/review-agent.contract';
import {
    IKodyRule,
    KodyRuleActivity,
    KodyRulesScope,
    KodyRulesType,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

/**
 * Why a finding was held back without its evidence ever being checked. The
 * rule still fired: what the finding was worth is unknown, not nothing.
 */
const UNCHECKED_WITHHOLD_REASONS: ReadonlySet<string> = new Set([
    'sandbox_unavailable',
    'evidence_deadline',
    'evidence_error',
]);

/** Files whose searched names the done log lists; the count covers all. */
const MAX_FILES_IN_SYMBOLS_LOG = 20;

/**
 * Agent that validates code changes against Kody Rules (team-defined rules).
 *
 * Unlike the bug/security/performance agents that look for general issues,
 * this agent focuses exclusively on checking whether changed code violates
 * the team's custom rules (scope: FILE and PULL_REQUEST, type: STANDARD).
 *
 * Memory rules (type: MEMORY) are handled by the other agents via their
 * system prompts — this agent only handles formal STANDARD rules.
 */
@Injectable()
export class KodyRulesAgentProvider extends BaseCodeReviewAgentProvider {
    private readonly shardLogger = createLogger('KodyRulesShardedAgent');

    constructor(
        permissionValidationService: PermissionValidationService,
        observabilityService: ObservabilityService,
        @Optional()
        documentationSearchService?: DocumentationSearchExaService,
        @Optional()
        byokErrorCounter?: ByokErrorCounter,
        // Resolves each rule's `@file:` citations from the Context OS
        // (contextReferenceId). @Optional so unit tests can `new` the provider
        // without it — absent = external refs simply aren't inlined.
        @Optional()
        private readonly externalReferenceLoaderService?: ExternalReferenceLoaderService,
        // Stamps which rules were evaluated and fired; the unused auto-pause
        // reads them. Absent in evals, which build the provider by hand.
        @Optional()
        @Inject(KODY_RULES_SERVICE_TOKEN)
        private readonly ruleActivityRecorder?: Pick<
            IKodyRulesService,
            'recordRuleActivity'
        >,
    ) {
        super(
            permissionValidationService,
            observabilityService,
            documentationSearchService,
            byokErrorCounter,
        );
    }

    // Fire-and-forget: a failed stamp must never fail or slow the review.
    private recordRuleActivity(
        input: ReviewAgentInput,
        activity: KodyRuleActivity,
    ): void {
        const organizationId = input.organizationAndTeamData?.organizationId;
        if (
            !this.ruleActivityRecorder ||
            !organizationId ||
            !activity.evaluated.length
        )
            return;
        this.ruleActivityRecorder
            .recordRuleActivity(organizationId, activity, new Date())
            .catch((error) =>
                this.shardLogger.warn({
                    message: `[kody-rules] could not record rule activity for PR#${input.prNumber}`,
                    context: this.getIdentity().name,
                    error,
                    metadata: {
                        organizationId,
                        prNumber: input.prNumber,
                        evaluated: activity.evaluated.length,
                        fired: activity.fired.length,
                    },
                }),
            );
    }

    protected getIdentity(): ReviewAgentIdentity {
        return {
            name: 'kodus-rules-review-agent',
            description:
                'Code review agent specialized in validating code changes against ' +
                'team-defined rules and conventions. Investigates code to check ' +
                'compliance with each rule before reporting violations.',
            goal:
                'Check every applicable rule against the changed code. ' +
                'Only report violations you confirmed with evidence from the code.',
            expertise: [
                'Custom team rule validation',
                'Convention compliance checking',
                'Path-based rule filtering',
                'Code pattern matching against examples',
            ],
        };
    }

    protected getCategoryLabel(): string {
        return 'kody_rules';
    }

    /**
     * Override execute to filter team rules and forward them to the base
     * agent. The previous implementation stashed the formatted rules on a
     * `this.currentRules` field, but since the provider is a NestJS
     * singleton that field raced across concurrent reviews — two orgs
     * hitting the same worker at once could end up validated against each
     * other's rules. Now we pre-filter the `active`/non-memory rules and
     * let the base class read them off the input object, so there is no
     * shared mutable state per request.
     */
    async execute(
        input: ReviewAgentInput & { kodyRules?: Partial<IKodyRule>[] },
    ): Promise<ReviewAgentOutput> {
        const rules = (input.kodyRules || []).filter(
            (r) => r.type !== KodyRulesType.MEMORY && r.status === 'active',
        );

        if (rules.length === 0) {
            return {
                suggestions: [],
                agentName: this.getIdentity().name,
                turnsUsed: 0,
                durationMs: 0,
            };
        }

        // Synchronous over every rule and changed file: a PR with hundreds of
        // rules held workers 3-7 s around here without a label (Nov 2026).
        const formatted = timeSync(
            'kody-rules format rules',
            () => this.formatKodyRules(rules, input.changedFiles),
            () => kodyRulesInputSize(rules, input.changedFiles),
        );

        if (!formatted) {
            return {
                suggestions: [],
                agentName: this.getIdentity().name,
                turnsUsed: 0,
                durationMs: 0,
            };
        }

        // DETERMINISTIC SHARDED PATH (issue #1449).
        //
        // The old agentic loop (super.execute) let the LLM decide which files
        // to open within a turn budget; on large PRs it starved and never read
        // the violating file (measured: gpt-5.4 40%, kimi 58% occurrence-recall
        // on the frozen github-cases set). We replace the traversal with a
        // deterministic file×rule sweep: code iterates every changed file and
        // issues ONE single-shot judgment per file with its path-applicable
        // rules batched in, plus one whole-PR call for pull-request-scope rules.
        // Coverage is now structural (the model only judges, never decides where
        // to look). Validated at 91-100% occurrence-recall across gpt-5.4 /
        // gpt-5.4-mini / kimi at ~same-or-lower cost.
        const startTime = Date.now();

        // Route each rule by its compiled shape (issue #1449, reshaped by #1831):
        //   T0 mechanical (has a `detector`) → the regex runs in code and
        //     ROUTES: it decides which (rule, file) pairs are worth an LLM
        //     call. It no longer publishes anything on its own.
        //   T1/T2 semantic (no detector) → the sharded single-shot LLM judge,
        //     over every path-applicable file, exactly as before.
        //
        // Both streams then meet in the SAME judge, so a mechanical rule gets
        // the same "does this really violate the rule, in this file's language
        // and context?" question a semantic one gets. The detector publishing
        // straight to the PR is what produced a 44.6% thumbs-down rate against
        // the judge's 6.2% (issue #1831): a regex cannot see that the line it
        // matched is JavaScript inside an .erb template, SQL inside a heredoc,
        // or simply a language the rule was never about.
        const mechanicalRules = rules.filter((r) => r.detector);

        // T0 — run compiled detectors in code. Pure code, no LLM: this is still
        // the cheap part, it just yields candidates instead of comments.
        const detectorHits = timeSync(
            'kody-rules detectors',
            () => buildDetectorCandidates(mechanicalRules, input.changedFiles),
            () => kodyRulesInputSize(mechanicalRules, input.changedFiles),
        );
        // Read through `reviewUnitKey`: the atoms of one decomposed rule share
        // the parent uuid, so a uuid-keyed read counts (and judges) a sibling's
        // hits as this unit's own (#2509).
        const rulesWithHits = mechanicalRules.filter((r) => {
            const key = reviewUnitKey(r);
            return !!key && !!detectorHits.get(key)?.size;
        }).length;
        const candidateCount = [...detectorHits.values()].reduce(
            (n, perFile) =>
                n +
                [...perFile.values()].reduce((m, lines) => m + lines.length, 0),
            0,
        );

        const semanticRules = rules.filter((r) => !r.detector);

        // Every rule the judge could have something to say about: the semantic
        // ones always, plus the mechanical ones whose detector actually fired.
        // A mechanical rule that matched nothing costs nothing — no shard is
        // created for it — which is what keeps T0's cost argument intact.
        const judgeRules = [
            ...semanticRules,
            ...mechanicalRules.filter((r) => {
                const key = reviewUnitKey(r);
                return !!key && !!detectorHits.get(key)?.size;
            }),
        ];

        // ONE lookup for the whole review (issue #1826, KRC-22). The empty-read
        // protection flips `available` on the instance itself, so a second
        // instance built later would go on reading silence as evidence after
        // the first had already caught the lookup lying. Absent means
        // unavailable, never "assume a lookup": buildRepoLookup(undefined) is
        // the fail-closed lookup whose accessors all throw.
        const lookup = input.repoLookup ?? buildRepoLookup(undefined);

        // Positive control, before anything trusts that lookup (KRC-22). Read a
        // file this PR is known to have changed: empty content back from an
        // allegedly available lookup means it is answering with silence, and
        // every retrieval and claim check below would take that silence for
        // evidence. Target the biggest patch among the files that still exist —
        // a deleted file, or one with no patch, could legitimately read empty
        // and would disable the lookup for a whole review on a false signal.
        if (lookup.available) {
            const probeTarget = (input.changedFiles ?? [])
                .filter(
                    (file) =>
                        !!file?.filename &&
                        file.status !== 'removed' &&
                        (file.patch?.length ?? 0) > 0,
                )
                .sort(
                    (a, b) => (b.patch?.length ?? 0) - (a.patch?.length ?? 0),
                )[0]?.filename;
            if (probeTarget) {
                await lookup.probe(probeTarget);
            }
        }

        let judgeViolations: ShardViolation[] = [];
        let shardsRun = 0;
        let shardsErrored = 0;
        const contextWarnings: ReviewWarning[] = [];
        let judgeModelName = 'unknown';
        let evidenceSkippedTotal = 0;
        // Files whose symbol-references rules were judged on the diff because
        // the hunk names nothing to search for (#2947): not a failure, counted
        // so the case stays visible in the run's log.
        let symbolReferencesUnsearched = 0;
        // The names each file searched, so a rule's miss can be traced to what
        // its lookup was asked; bounded, the names are identifiers only.
        const symbolsSearched: Record<string, string[]> = {};
        let symbolReferencesOverCap = 0;
        if (judgeRules.length > 0) {
            const { byokConfig, main } = await resolveReviewAgentModel(
                input,
                this.permissionValidationService,
                // Route the Kody-Rules review agent to its own task — falls back
                // to the org's codeReview model when no override is set.
                LLM_TASK.kodyRulesReview,
            );
            judgeModelName = main.modelName;

            // Resolve the org's Kody Language into a human-readable label
            // (e.g. "pt-BR" -> "Portuguese (Brazil)") via the SAME helper
            // every other review agent uses (prompt-builder.ts), and thread
            // it into the sharded judge below. Without this, both shard
            // prompts are static English strings with no language
            // templating, so a PR-scope kody-rules finding's
            // suggestionContent ships in raw English regardless of the
            // org's configured language — the exact bug reported on
            // a customer GitLab MR (file-scope findings get a second
            // chance via formatSuggestionContent downstream; PR-scope ones
            // do not — see kody-rules-sharded.judge.ts's ShardedJudgeInput
            // doc comment).
            const languageLabel = resolveLanguageLabel(
                input.languageResultPrompt,
            );
            this.shardLogger.log({
                message: `[AGENT] ${this.getIdentity().name} (sharded) using model: ${main.modelName} for PR#${input.prNumber} (${semanticRules.length} semantic, ${mechanicalRules.length} mechanical rules; ${rulesWithHits} with detector hits -> ${candidateCount} candidate line(s) to confirm)`,
                context: this.getIdentity().name,
            });

            // Single-shot structured call on the LOCAL (Vercel) stack — no tools,
            // no loop. One model = the org's BYOK model or our
            // managed default (kimi-k2.7-code via Moonshot); there is no 2nd-model
            // fallback (removed in 04b-05), only the same-model latency guard.
            // See runStructuredReviewCall for the model policy. runAiSdkLLMInSpan
            // (inside the helper) emits the `tu`-stamped LLM-usage span so the
            // sharded path's tokens still reach the user-facing token analytics.
            const verifyEvidence = kodyRuleEvidenceVerifier(
                input,
                byokConfig ?? undefined,
                lookup.available && !!input.remoteCommands,
            );
            const scheduleEvidence = pLimit(4); // shared across all shards of this review
            // The evidence time budget runs on a clock that stops while any
            // check waits a window a per-minute 429 names: under a limit the
            // whole review shares, those waits are the provider's queue, not
            // evidence work, and the budget ran out on them (#2130).
            const evidenceClock = new RateLimitPausedClock();
            let evidenceChecks = 0;
            let evidenceFailures = 0;
            let evidenceSkipped = 0;
            // Rules with a finding withheld unchecked (see the reasons above).
            const firedUnchecked = new Set<string>();
            const runJudge: RunJudge = async (shard) => {
                const { system, user, filename, cachePrefixes, onAnswered } =
                    shard;
                // The validate step recovers or rejects an off-shape reply but
                // has no org or PR; this call logs what it did, with them.
                const reshapes: ShardReplyReshape[] = [];
                try {
                    const parsed = await LLM.run({
                        byokConfig: byokConfig ?? undefined,
                        // Wire schema, NOT the zod object: zodSchema() would
                        // re-derive `required` from the zod input side and
                        // reintroduce the OpenAI-strict 400. See the
                        // shardViolationsWireSchema doc.
                        schema: buildShardViolationsWireSchema(
                            (e) => reshapes.push(e),
                            shard.verifyRepositoryFacts,
                        ),
                        // The shard model (managed kimi-k2.7) answers a bare `[]` for
                        // "no violations" or `[{…}]` when it found some, instead of the
                        // `{violations:…}` envelope — valid JSON of the wrong shape that
                        // fails the wire schema. Opt into deterministic re-shape so `[]`
                        // becomes a clean `{violations:[]}` (no false "rules not
                        // applied", no wasted re-ask) and a bare array with real
                        // violations is recovered rather than dropped (#1786 / prod
                        // audit 2026-09).
                        recoverEnvelopeShape: true,
                        system,
                        user,
                        runName: 'kodus-rules-review-agent.shard',
                        // A cancelled review stops its shard, including the
                        // rate-limit windows it waits.
                        signal: input.parentSignal,
                        // Shards with the same rules open with the same text;
                        // marking it lets the provider serve it from cache.
                        ...(cachePrefixes?.length
                            ? { promptCache: { userPrefixes: cachePrefixes } }
                            : {}),
                        organizationId:
                            input.organizationAndTeamData?.organizationId,
                        attrs: {
                            prNumber: input.prNumber,
                            agentName: this.getIdentity().name,
                            ...(filename ? { file: filename } : {}),
                        },
                    }).then((answer) => {
                        // Siblings can read this shard's cache from here on,
                        // while its findings' evidence is still being checked.
                        // A call that failed cached nothing to read.
                        onAnswered?.();
                        return answer;
                    });
                    const candidates = parsed?.violations ?? [];
                    const evidenceDeadline = evidenceClock.now() + 180_000;
                    const evidenceWallDeadline = Date.now() + EVIDENCE_WALL_MS;
                    const evaluated = await Promise.all(
                        candidates.map(async (candidate: RawShardViolation) => {
                            const rule = ruleForCandidate(candidate, shard);
                            if (
                                filename !== null &&
                                !candidate.needsRepositoryEvidence &&
                                (!rule ||
                                    rule.detector ||
                                    !lookup.available ||
                                    !input.remoteCommands)
                            ) {
                                return candidate;
                            }
                            return scheduleEvidence(async () => {
                                const metadata = {
                                    ...input.organizationAndTeamData,
                                    prNumber: input.prNumber,
                                    filename,
                                    line: candidate.relevantLinesStart,
                                    ruleId: rule?.uuid,
                                    shardRuleId: candidate.ruleId,
                                };
                                let reason: string;
                                if (
                                    evidenceClock.now() >= evidenceDeadline ||
                                    Date.now() >= evidenceWallDeadline ||
                                    input.parentSignal?.aborted
                                ) {
                                    evidenceSkipped++;
                                    reason = 'evidence_deadline';
                                } else {
                                    evidenceChecks++;
                                    try {
                                        reason = await evidenceClock.run(() =>
                                            verifyEvidence(
                                                candidate,
                                                shard,
                                                evidenceDeadline,
                                                evidenceClock,
                                                evidenceWallDeadline,
                                            ),
                                        );
                                        if (reason === 'verified')
                                            return {
                                                ...candidate,
                                                evidenceVerified: true,
                                            };
                                        // Shown in the PR title or description,
                                        // not in the line the shard cited: it
                                        // goes PR-level on its file (#2420),
                                        // with no code to anchor it inline.
                                        if (reason === 'verified_pr_metadata')
                                            return {
                                                ...candidate,
                                                relevantLinesStart: null,
                                                relevantLinesEnd: null,
                                                existingCode: null,
                                                improvedCode: null,
                                                evidenceVerified: true,
                                            };
                                        if (reason === 'sandbox_unavailable')
                                            evidenceFailures++;
                                    } catch (error) {
                                        evidenceFailures++;
                                        reason = 'evidence_error';
                                        this.shardLogger.warn({
                                            message:
                                                'Kody Rule evidence check failed',
                                            context: this.getIdentity().name,
                                            error,
                                            metadata,
                                        });
                                    }
                                }
                                if (
                                    rule?.uuid &&
                                    UNCHECKED_WITHHOLD_REASONS.has(reason)
                                )
                                    firedUnchecked.add(rule.uuid);
                                this.shardLogger.log({
                                    message:
                                        'Kody Rule candidate withheld without verified evidence',
                                    context: this.getIdentity().name,
                                    metadata: { ...metadata, reason },
                                });
                                return null;
                            });
                        }),
                    );
                    return evaluated.filter(
                        (entry): entry is RawShardViolation => entry !== null,
                    );
                } finally {
                    if (reshapes.length > 0) {
                        this.shardLogger.warn({
                            message: `${LLM_ENVELOPE_TAG} off-shape kody-rules shard reply (${reshapes
                                .map((r) =>
                                    r.kind === 'recovered'
                                        ? `recovered: ${r.reason}`
                                        : 'rejected: no violations key',
                                )
                                .join(', ')})`,
                            context: 'KodyRulesShardedAgent',
                            metadata: {
                                organizationAndTeamData:
                                    input.organizationAndTeamData,
                                prNumber: input.prNumber,
                                file: filename ?? null,
                                reshapes,
                            },
                        });
                    }
                }
            };

            // The files the rules point at, so the judge sees the full
            // convention. Two sources: the rule's own `sourcePath` (IDE sync /
            // centralized config), read through the sandbox at the PR head; and
            // the `@file:` citations in the rule body, stored as a
            // `contextReferenceId` and resolved through the Context OS at the
            // base branch. Both are keyed by rule uuid and printed once per
            // shard, never appended to the rule text: a rule decomposed into
            // atoms reaches here as one unit per atom, all sharing the parent's
            // uuid and references (#2508). Best-effort: any failure leaves the
            // rule judged on its text alone.
            const rulesForJudge = judgeRules;
            const logMetadata = {
                organizationAndTeamData: input.organizationAndTeamData,
                prNumber: input.prNumber,
            };
            const loaded = await Promise.allSettled([
                loadRuleSourceReferences(
                    judgeRules,
                    input.remoteCommands?.read?.bind(input.remoteCommands),
                    { logger: this.shardLogger, logMetadata },
                ),
                this.loadContextOsReferences(judgeRules, input),
            ]);
            const references = mergeRuleReferences(
                ...loaded.map((result, i) => {
                    if (result.status === 'fulfilled') return result.value;
                    const source = i === 0 ? 'rule source file' : 'Context OS';
                    this.shardLogger.warn({
                        message: `[kody-rules-shard] ${source} reference load failed for PR#${input.prNumber}; judging without those references: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
                        context: this.getIdentity().name,
                        metadata: { ...logMetadata, err: result.reason },
                    });
                    return new Map();
                }),
            );

            // ── issue #1826, step 1: the file shard carries its file whole ──
            //
            // The judge sees one file's hunks plus about three lines around
            // them, so the largest class of broken rule — "is this import used
            // later in the file", "is this function too long", "does this class
            // have a docstring" — cannot be judged at all, and #1724 is what
            // that looks like when the model answers anyway.
            //
            // Unconditional on purpose. It is not gated on a rule declaring a
            // need, because a declaration can be wrong in the direction that
            // silently stops judging the rule, and because the shard is already
            // per-file: the file is the unit it was built around. Nothing here
            // knows a language, which matters when the customer's rules may
            // target any of them.
            //
            // Fail-soft everywhere: no sandbox, an unreadable path, or a file
            // over the prompt budget all degrade to exactly today's hunk-only
            // shard for that file.
            const fileContents = new Map<string, string>();
            if (lookup.available) {
                const fileLevelRules = rulesForJudge.filter(
                    (r) => r.scope !== KodyRulesScope.PULL_REQUEST,
                );
                const hasFileLevelRule = new Map<string, boolean>();
                for (const file of input.changedFiles ?? []) {
                    hasFileLevelRule.set(
                        file.filename,
                        fileLevelRules.some((r) =>
                            ruleAppliesToFile(file.filename, r.path),
                        ),
                    );
                }
                const readable = (input.changedFiles ?? []).filter(
                    (file) =>
                        // An added file is already whole inside its own diff;
                        // sending it twice buys nothing and doubles the prompt.
                        file.status !== 'added' &&
                        file.status !== 'removed' &&
                        hasFileLevelRule.get(file.filename) === true,
                );

                let cursor = 0;
                await Promise.all(
                    Array.from(
                        {
                            length: Math.min(
                                SHARD_CONCURRENCY_DEFAULT,
                                readable.length || 1,
                            ),
                        },
                        async () => {
                            while (cursor < readable.length) {
                                const file = readable[cursor++];
                                try {
                                    const text = await lookup.read(
                                        file.filename,
                                        1,
                                        FILE_CONTENT_MAX_LINES,
                                    );
                                    if (
                                        text?.trim() &&
                                        text.length <= FILE_CONTENT_BUDGET_CHARS
                                    ) {
                                        fileContents.set(file.filename, text);
                                    }
                                } catch (err) {
                                    this.shardLogger.warn({
                                        message: `[kody-rules] could not read ${file.filename} for PR#${input.prNumber}; that shard falls back to the diff alone: ${err instanceof Error ? err.message : String(err)}`,
                                        context: this.getIdentity().name,
                                        metadata: {
                                            organizationAndTeamData:
                                                input.organizationAndTeamData,
                                            prNumber: input.prNumber,
                                            filename: file.filename,
                                        },
                                    });
                                }
                            }
                        },
                    ),
                );
            }

            // Retrieve, per file, the repository slices the rules declared they
            // need (issue #1826), and record the ones we could NOT retrieve.
            // A rule that said the hunk is not enough, judged on the hunk
            // anyway, is the blind judgment this feature exists to remove — so
            // an unmet need takes that rule out of that file's shard and is
            // reported instead of being absorbed in silence.
            const changedFilenames = (input.changedFiles ?? []).map(
                (file) => file.filename,
            );
            const contextSlices = new Map<string, RetrievedSlice[]>();
            const unmetRules = new Map<string, Set<string>>();
            // A rule can be met in one file and unmet in another; it counts as
            // skipped only where it was never judged at all.
            const metSomewhere = new Set<string>();
            const unmetSomewhere = new Map<string, Partial<IKodyRule>>();
            // Why each unmet rule went unmet, by rule uuid (#2947).
            const unmetCauses = new Map<string, Set<RepoLookupCause>>();
            // Per rule uuid: the files it applied to, the files it was not
            // evaluated on, and the files it was judged on the diff alone
            // because the change named nothing to search for (#2947).
            const appliedFiles = new Map<string, string[]>();
            const unmetFiles = new Map<string, string[]>();
            const diffOnlyFiles = new Map<string, string[]>();
            const addFile = (
                map: Map<string, string[]>,
                uuid: string,
                filename: string,
            ) => map.set(uuid, [...(map.get(uuid) ?? []), filename]);

            const contextRules = rulesForJudge.filter(
                (r) =>
                    r.scope !== KodyRulesScope.PULL_REQUEST &&
                    needOf(r) !== 'diff-only',
            );
            const contextRuleByUuid = new Map(
                contextRules.map((r) => [r.uuid, r]),
            );

            // A PR-scope rule that declares a need is served by NOTHING: the
            // whole-PR pass is one call over the diff, and retrieval here is
            // per changed file. Silence is the wrong answer to that — the
            // author asked for context and would never learn it was ignored.
            // The classifier is told to answer `diff-only` for PR scope, so
            // reaching here means it did not, and that is worth seeing.
            const prScopeWithNeed = rulesForJudge.filter(
                (r) =>
                    r.scope === KodyRulesScope.PULL_REQUEST &&
                    needOf(r) !== 'diff-only',
            );
            if (prScopeWithNeed.length) {
                this.shardLogger.warn({
                    message: `[kody-rules] ${prScopeWithNeed.length} PR-scope rule(s) declare a context need that the whole-PR pass cannot serve for PR#${input.prNumber}; they are judged on the PR diff alone`,
                    context: this.getIdentity().name,
                    metadata: {
                        organizationAndTeamData: input.organizationAndTeamData,
                        prNumber: input.prNumber,
                        rules: prScopeWithNeed.map((r) => ({
                            uuid: r.uuid,
                            title: r.title,
                            need: needOf(r),
                        })),
                    },
                });
            }

            for (const file of contextRules.length
                ? (input.changedFiles ?? [])
                : []) {
                // The judge's own test, so a file the rule is never judged on
                // (another language, no detector hit) is neither searched
                // nor counted.
                const applicable = contextRules.filter((r) =>
                    ruleIsJudgedOnFile(file.filename, r, detectorHits),
                );
                if (applicable.length === 0) continue;

                const retrieved = await retrieveForShard({
                    file,
                    rules: applicable,
                    lookup,
                    changedFilenames,
                    logger: this.shardLogger,
                    // Step 1 above already read this file and will render it
                    // whole on the shard prompt. Retrieving it a second time
                    // as a `full-file` slice put two copies of the same text
                    // in one prompt, under two contradictory instructions.
                    wholeFileAlreadyOnPage: fileContents.has(file.filename),
                });

                if (retrieved.slices.length) {
                    contextSlices.set(file.filename, retrieved.slices);
                }
                if (retrieved.noSymbolToSearch) symbolReferencesUnsearched++;
                if (retrieved.symbolsSearched?.length) {
                    if (
                        Object.keys(symbolsSearched).length <
                        MAX_FILES_IN_SYMBOLS_LOG
                    ) {
                        symbolsSearched[file.filename] =
                            retrieved.symbolsSearched;
                    }
                    if (
                        (retrieved.symbolsNamed ?? 0) >
                        retrieved.symbolsSearched.length
                    ) {
                        symbolReferencesOverCap++;
                    }
                }
                const unmetUuids = new Set(
                    retrieved.unmet
                        .map((r) => r.uuid)
                        .filter((uuid): uuid is string => !!uuid),
                );
                if (unmetUuids.size) {
                    unmetRules.set(file.filename, unmetUuids);
                }
                for (const rule of applicable) {
                    if (!rule.uuid) continue;
                    addFile(appliedFiles, rule.uuid, file.filename);
                    if (unmetUuids.has(rule.uuid)) {
                        unmetSomewhere.set(rule.uuid, rule);
                        addFile(unmetFiles, rule.uuid, file.filename);
                        const causes =
                            unmetCauses.get(rule.uuid) ??
                            new Set<RepoLookupCause>();
                        causes.add(
                            retrieved.unmetCauses?.[needOf(rule)] ??
                                'lookup_failed',
                        );
                        unmetCauses.set(rule.uuid, causes);
                    } else {
                        metSomewhere.add(rule.uuid);
                        if (
                            retrieved.noSymbolToSearch &&
                            needOf(rule) === 'symbol-references'
                        ) {
                            addFile(diffOnlyFiles, rule.uuid, file.filename);
                        }
                    }
                }
            }

            const titleOf = (rule: Partial<IKodyRule>) =>
                rule.title || rule.uuid || 'untitled rule';
            // Not evaluated anywhere, and not evaluated on some files though
            // judged on others: both are named, or a rule skipped on 8 of 10
            // files reads as a clean pass on all 10 (#2947).
            const skippedRules = [...unmetSomewhere.entries()]
                .filter(([uuid]) => !metSomewhere.has(uuid))
                .map(([, rule]) => rule);
            const partlySkippedRules = [...unmetSomewhere.entries()]
                .filter(([uuid]) => metSomewhere.has(uuid))
                .map(([, rule]) => rule);

            if (skippedRules.length + partlySkippedRules.length > 0) {
                const notEvaluated = [...skippedRules, ...partlySkippedRules];
                const skippedTitles = notEvaluated.map(titleOf);
                // The notice keys counts by title: two skipped rules sharing
                // one would share a count, so such a title is named without.
                const sharedTitles = new Set(
                    skippedTitles.filter(
                        (title, i) => skippedTitles.indexOf(title) !== i,
                    ),
                );
                // One notice per cause, so each says whose move it is (#2947).
                const byCause = groupSkippedByCause(
                    notEvaluated,
                    (rule) => unmetCauses.get(rule.uuid ?? '') ?? new Set(),
                );
                const skipWarnings = [...byCause.entries()].map(
                    ([cause, rules]) =>
                        buildRuleContextUnavailableWarning({
                            skippedRuleTitles: rules.map(titleOf),
                            cause,
                            partialRules: Object.fromEntries(
                                rules
                                    .filter(
                                        (r) =>
                                            metSomewhere.has(r.uuid ?? '') &&
                                            !sharedTitles.has(titleOf(r)),
                                    )
                                    .map((r) => [
                                        titleOf(r),
                                        {
                                            files:
                                                unmetFiles.get(r.uuid ?? '') ??
                                                [],
                                            of: (
                                                appliedFiles.get(
                                                    r.uuid ?? '',
                                                ) ?? []
                                            ).length,
                                        },
                                    ]),
                            ),
                            modelName: main.modelName,
                            agentName: this.getIdentity().name,
                        }),
                );
                const causesInWords = [...byCause.keys()]
                    .map((cause) => RULE_CONTEXT_CAUSE_WORDS[cause])
                    .join('; ');

                // Every rule this review had was skipped, so there is nothing
                // left to judge. Reporting that as a completed review would
                // hand the org a green check for a review that evaluated none
                // of its rules — the same lie the all-shards-failed escalation
                // below exists to prevent, so it escalates the same way and the
                // message names what was skipped (KRC-31).
                if (skippedRules.length === judgeRules.length) {
                    // Carry the notice on the error: a thrown agent is dropped
                    // by allSettled, and the escalation message itself renders
                    // only for a FAILED review — kody-rules is not critical, so
                    // this review is partial and the message alone would never
                    // reach the PR (Verifier round 2, gap 2).
                    throw new AgentDegradedError(
                        `Kody Rules could not be evaluated: all ${skippedRules.length} rule(s) need repository context this review could not retrieve (${causesInWords}), so none was applied to this PR. Skipped: ${skippedTitles.join(', ')}.`,
                        skipWarnings,
                    );
                }

                contextWarnings.push(...skipWarnings);
                this.shardLogger.warn({
                    message: `[kody-rules] ${notEvaluated.length} rule(s) were NOT judged on every file for PR#${input.prNumber} (${partlySkippedRules.length} of them judged on some files): the repository context they declared they need could not be retrieved (${causesInWords}). Skipped: ${skippedTitles.join(', ')}.`,
                    context: this.getIdentity().name,
                    metadata: {
                        organizationAndTeamData: input.organizationAndTeamData,
                        prNumber: input.prNumber,
                        skippedRuleUuids: skippedRules.map((r) => r.uuid),
                        partlySkippedRuleUuids: partlySkippedRules.map(
                            (r) => r.uuid,
                        ),
                        skippedRuleTitles: skippedTitles,
                        causes: Object.fromEntries(
                            [...byCause.entries()].map(([cause, rules]) => [
                                cause,
                                rules.map((r) => r.uuid),
                            ]),
                        ),
                        lookupAvailable: lookup.available,
                        unavailableReason: lookup.unavailableReason,
                    },
                });
            }

            if (diffOnlyFiles.size) {
                contextWarnings.push(
                    buildRuleJudgedOnDiffWarning({
                        rules: [...diffOnlyFiles.entries()].map(
                            ([uuid, files]) => ({
                                title: titleOf(
                                    contextRuleByUuid.get(uuid) ?? {},
                                ),
                                files,
                                of: (appliedFiles.get(uuid) ?? []).length,
                            }),
                        ),
                        modelName: main.modelName,
                        agentName: this.getIdentity().name,
                    }),
                );
            }

            // Open the Langfuse root observation the sharded judge runs under.
            // Every OTHER review agent runs inside runAgentWithTrace (via the
            // base provider's agentic loop); this override bypassed super.execute
            // and with it that wrapper, so the shard `generateText` spans emitted
            // detached — no named trace, no org/team/PR/session tags — and the
            // agent showed ZERO traces in Langfuse. Wrapping the judge here nests
            // every shard span under a `kodus-rules-review-agent` trace, tagged
            // like the generalist. No-op passthrough when tracing is disabled.
            const result = await runAgentWithTrace(
                {
                    traceName: this.getIdentity().name,
                    organizationId:
                        input.organizationAndTeamData?.organizationId,
                    teamId: input.organizationAndTeamData?.teamId,
                    prNumber: input.prNumber,
                    repositoryId: input.repositoryId,
                },
                // Sanitized span input: shape only, never the file patches.
                {
                    prNumber: input.prNumber,
                    semanticRules: semanticRules.length,
                    mechanicalRules: mechanicalRules.length,
                    detectorCandidates: candidateCount,
                    changedFiles: input.changedFiles?.length ?? 0,
                },
                () =>
                    judgeKodyRulesSharded({
                        changedFiles: input.changedFiles,
                        incrementalDiff: input.incrementalDiff,
                        prFilePaths: input.prFilePaths,
                        rules: rulesForJudge,
                        runJudge,
                        prTitle: input.prTitle,
                        prBody: input.prBody,
                        logger: this.shardLogger,
                        languageLabel,
                        detectorHits,
                        contextSlices,
                        unmetRules,
                        fileContents,
                        references,
                    }),
            );
            judgeViolations = result.violations;
            shardsRun = result.shardsRun;
            shardsErrored = result.shardsErrored;
            evidenceSkippedTotal = evidenceSkipped;
            const evaluated = result.evaluatedRuleUuids ?? [];
            this.recordRuleActivity(input, {
                evaluated,
                fired: [
                    ...new Set([
                        ...(result.firedRuleUuids ?? []),
                        ...evaluated.filter((uuid) => firedUnchecked.has(uuid)),
                    ]),
                ],
            });
            if (result.providerRefusal) {
                this.shardLogger.warn({
                    message: `[kody-rules] the model provider refused PR#${input.prNumber} (${result.providerRefusal}); the remaining shards were skipped instead of called`,
                    context: this.getIdentity().name,
                    metadata: {
                        organizationAndTeamData: input.organizationAndTeamData,
                        prNumber: input.prNumber,
                        category: result.providerRefusal,
                        shardsRun: result.shardsRun,
                        shardsErrored: result.shardsErrored,
                    },
                });
            }
            if (evidenceSkipped) {
                contextWarnings.push({
                    kind: 'KODY_RULES_PARTIAL',
                    reason: 'evidence_deadline',
                    contextWindowTokens: 0,
                    modelName: main.modelName,
                    agentName: this.getIdentity().name,
                    detail: `${evidenceSkipped} Kody Rules candidate(s) were not checked because the evidence time budget expired`,
                });
            }
            if (evidenceFailures) {
                contextWarnings.push(
                    buildKodyRulesPartialWarning({
                        failed: evidenceFailures,
                        total: evidenceChecks,
                        modelName: main.modelName,
                        agentName: this.getIdentity().name,
                    }),
                );
            }

            const { referenceStats, promptCacheStats } = result;
            if (promptCacheStats?.fileShards > 0) {
                this.shardLogger.log?.({
                    message: `[kody-rules-shard] prompt cache: ${promptCacheStats.fileShards} file shard(s) in ${promptCacheStats.groups} head group(s), ${promptCacheStats.sharedGroups} shared; ${promptCacheStats.siblingsAfterLeader} of ${promptCacheStats.siblings} sibling(s) read their leader, ${promptCacheStats.siblingsEarly} sent early; ${promptCacheStats.idleWaits} wait(s), ${promptCacheStats.idleWaitMs} ms; ${promptCacheStats.leadersReleasedAtAnswer} leader(s) released at the model's answer`,
                    context: this.getIdentity().name,
                    metadata: { ...logMetadata, ...promptCacheStats },
                });
            }
            if (referenceStats?.shards > 0) {
                this.shardLogger.log?.({
                    message: `[kody-rules-shard] printed ${referenceStats.entries} reference file(s) across ${referenceStats.shards} shard(s); per-rule inlining would have printed ${referenceStats.perUnitCopies}`,
                    context: this.getIdentity().name,
                    metadata: { ...logMetadata, ...referenceStats },
                });
            }

            // Escalate a TOTAL shard failure. When every judge shard errored
            // (e.g. an OpenAI-strict wire-schema 400 for a BYOK org, which
            // 400s every shard identically — the #1523/#1526 regression), the
            // judge path returns zero violations and the review used to
            // complete "successfully" with only warn logs — a green review
            // that evaluated none of its semantic kody-rules. Throw so the
            // orchestrator's allSettled marks this agent PARTIAL_ERROR
            // (surfaced by execution health) instead of silently reporting a
            // healthy, rule-free review. A partial shard failure still
            // degrades to the surviving shards' findings, as before.
            // The message reaches the PR logs UI and the check text, so it
            // states what happened and what to do — the reasoning above is for
            // whoever reads this code, and the diagnostic breadcrumbs
            // (wire-schema 400 / provider outage / model unavailability) are in
            // the shard warn logs.
            if (shardsRun > 0 && shardsErrored === shardsRun) {
                // Since #1831 a mechanical rule is confirmed by this same judge,
                // so a T0-only org reaches this escalation for the first time.
                // That is correct — the judge failing now genuinely means those
                // rules were NOT applied, where before the regex had already
                // decided — but the message must not claim "semantic" rules the
                // org may not have.
                const kind =
                    semanticRules.length > 0
                        ? 'Kody Rules'
                        : 'mechanical Kody Rules';
                throw new Error(
                    `Kody Rules could not be evaluated: all ${shardsRun} rule check(s) failed to run. Your ${kind} were not applied to this PR.`,
                );
            }

            // Surface a PARTIAL shard failure (some shards died while others
            // posted). We deliberately do NOT throw — the surviving shards'
            // findings still ship — but a silent degrade is exactly the
            // "one shard dead while the other posts" shape of the wire-schema
            // regression: the review looks healthy yet a subset of semantic
            // kody-rules were never evaluated, and today that only shows up as
            // an `, N errored` fragment in an info line (easy to miss, not
            // alertable). Emit a structured WARN with the counts so the
            // partial degrade is greppable/alertable per-execution.
            if (shardsErrored > 0 && shardsErrored < shardsRun) {
                contextWarnings.push(
                    buildKodyRulesPartialWarning({
                        failed: shardsErrored,
                        total: shardsRun,
                        modelName: main.modelName,
                        agentName: this.getIdentity().name,
                    }),
                );
                this.shardLogger.warn({
                    message: `[kody-rules] PARTIAL judge-shard failure for PR#${input.prNumber}: ${shardsErrored}/${shardsRun} shard(s) errored — the surviving ${shardsRun - shardsErrored} shard(s) posted, but the semantic kody-rules on the failed shard(s) were NOT evaluated. Review degraded (not failed). Check the shard warn logs for the cause (wire-schema 400 / provider blip / model unavailability).`,
                    context: this.getIdentity().name,
                    metadata: {
                        prNumber: input.prNumber,
                        shardsRun,
                        shardsErrored,
                        shardsSucceeded: shardsRun - shardsErrored,
                    },
                });
            }
        }

        // One stream now: everything the judge confirmed. Detector hits reach
        // the PR only through it (issue #1831), so downstream mapping / verify /
        // dedup see a single, uniformly-confirmed set of findings — which also
        // means the claim check below covers BOTH streams for free.
        //
        // This is the only merit check this path has: it bypasses super.execute
        // and with it the agentic finder's `verify` gate, so between the model's
        // word and the published comment nothing else looks. A finding that
        // asserts something about the repository gets that assertion refuted
        // here, before mapping, and is dropped when the repository disagrees or
        // when we could not look at all (issue #1826).
        const claimCheck = await checkClaims({
            violations: judgeViolations,
            changedFiles: input.changedFiles ?? [],
            // The same instance the retrieval above used, so a mid-review flip
            // reaches the claim check too (KRC-22).
            lookup,
            logger: this.shardLogger,
            organizationId: input.organizationAndTeamData?.organizationId,
        });

        for (const { violation, reason } of claimCheck.dropped) {
            this.shardLogger.warn({
                message: `[kody-rules] discarded a finding for PR#${input.prNumber}: ${reason}`,
                context: this.getIdentity().name,
                metadata: {
                    // Without the org/team the discard log cannot be attributed
                    // to a customer, which is the whole point of keeping it.
                    organizationAndTeamData: input.organizationAndTeamData,
                    prNumber: input.prNumber,
                    ruleUuid: violation.ruleUuid,
                    filename: violation.relevantFile,
                    claimKind: violation.claimKind,
                    reason,
                },
            });
        }

        const allViolations: ShardViolation[] = [...claimCheck.kept];

        // Reuse the shared finding→CodeSuggestion mapping (ruleUuid
        // reconciliation, path canonicalization, kody-rule severity) so verify
        // / dedup downstream behave exactly as with the agentic path.
        const mapped = mapAgentFindings(
            { findings: { suggestions: allViolations } },
            {
                changedFiles: input.changedFiles,
                kodyRules: rules,
                prNumber: input.prNumber,
                isKodyRules: true,
                identityName: this.getIdentity().name,
                labelPolicy: {
                    categoryLabel: this.getCategoryLabel(),
                    allowedLabels: this.getAllowedSuggestionLabels(input),
                    supportsMixed: this.supportsMixedLabels(),
                },
                logger: this.shardLogger,
            },
        );

        if (mapped.droppedForPath > 0) {
            contextWarnings.push(
                buildPathMismatchWarning({
                    count: mapped.droppedForPath,
                    modelName: judgeModelName,
                    agentName: this.getIdentity().name,
                }),
            );
        }

        const durationMs = Date.now() - startTime;
        // How hard the repository was actually consulted. A review that
        // retrieved nothing and refuted nothing looks identical to a clean PR
        // in every other line of this log; `lookupFailures > 0` while the
        // lookup still reports available is the shape of a silently degraded
        // review, and it is the only place that distinction is visible.
        // `input.repoLookup` is injected by the caller, so this must survive a
        // lookup built before `stats` existed. A crash here would fail the
        // whole review to write a log line — the counters are diagnostics, and
        // diagnostics never get to be load-bearing.
        const ls = lookup.stats ?? {
            grep: 0,
            read: 0,
            exists: 0,
            failures: 0,
        };
        const lookupSummary = lookup.available
            ? `lookup ${ls.grep} grep / ${ls.read} read / ${ls.exists} exists${ls.failures ? `, ${ls.failures} FAILED` : ''}`
            : `lookup unavailable (${lookup.unavailableReason})`;

        this.shardLogger.log({
            message: `[AGENT] ${this.getIdentity().name} (sharded) done for PR#${input.prNumber}: ${mapped.suggestions.length} suggestions (${judgeViolations.length} confirmed across ${shardsRun} shards${shardsErrored ? `, ${shardsErrored} errored` : ''}${claimCheck.dropped.length ? `, ${claimCheck.dropped.length} discarded by the claim check` : ''}; ${candidateCount} detector candidate(s) offered; ${lookupSummary}) in ${durationMs}ms`,
            context: this.getIdentity().name,
            metadata: {
                organizationAndTeamData: input.organizationAndTeamData,
                prNumber: input.prNumber,
                shardsRun,
                shardsErrored,
                suggestions: mapped.suggestions.length,
                claimsDropped: claimCheck.dropped.length,
                lookupAvailable: lookup.available,
                lookupUnavailableReason: lookup.unavailableReason || undefined,
                lookupGrep: ls.grep,
                lookupRead: ls.read,
                lookupExists: ls.exists,
                lookupFailures: ls.failures,
                symbolReferencesUnsearched,
                ...(Object.keys(symbolsSearched).length
                    ? { symbolsSearched, symbolReferencesOverCap }
                    : {}),
            },
        });

        return {
            suggestions: mapped.suggestions,
            agentName: this.getIdentity().name,
            turnsUsed: shardsRun,
            durationMs,
            shardsRun,
            shardsErrored,
            evidenceSkipped: evidenceSkippedTotal,
            ...(contextWarnings.length ? { warnings: contextWarnings } : {}),
        };
    }

    /**
     * The category prompt of the AGENTIC path, which this provider no longer
     * takes: `execute` above returns from the sharded judge and never calls
     * `super.execute`, and `getCategoryPrompt` is reached only through the
     * base provider's `promptMeta`, which only `super.execute` calls. It stays
     * because the base declares it abstract, and because the specs exercise the
     * rule composition through it.
     *
     * It said "Investigate with tools: Use readFile/grep to verify" (issue
     * #1826). Nothing in this provider gives the model a tool — `RunJudge`
     * takes a system string and a user string and returns JSON. Text promising
     * a capability that does not exist is worse than no text: it is the reason
     * the model asserted "this import is unused" as if it had checked (#1724).
     * Anything the judge needs is retrieved by code and inlined before the call.
     *
     * The rule section is derived from `input.kodyRules` each call rather than
     * from instance state, so concurrent reviews cannot see each other's rules.
     */
    protected getCategoryPrompt(input: ReviewAgentInput): string {
        const rules = (
            (
                input as ReviewAgentInput & {
                    kodyRules?: Partial<IKodyRule>[];
                }
            ).kodyRules || []
        ).filter(
            (r) => r.type !== KodyRulesType.MEMORY && r.status === 'active',
        );
        const formatted = this.formatKodyRules(rules, input.changedFiles);

        const base = `## Focus: Team Rules & Conventions

You validate code against the team's custom rules listed below. Your ONLY job is to check these rules — do not look for general bugs, security issues, or performance problems.

### How to analyze:
1. **Read each rule carefully**: Understand what the rule requires and what path patterns it applies to.
2. **Check applicability**: Only check a rule if the changed files match its path pattern (if specified).
3. **Judge from what you were given**: the changed lines, plus whatever repository context was retrieved and inlined for you above. You have no tools; if the evidence for a rule is not on this page, do not assert it.
4. **Use examples**: If a rule has examples, compare the changed code against them.
5. **Report violations only**: Do NOT report code that correctly follows the rules.

### What to report:
- Code that violates a specific team rule
- Include which rule was violated (by title)
- Include evidence from the code showing the violation
- **Report EVERY occurrence, not just the first.** If the same rule is violated
  on multiple lines — even within the same file — emit a SEPARATE finding for
  EACH violating line, each anchored to its own relevantLinesStart. Do NOT
  collapse repeated violations of one rule into a single finding; downstream
  dedup folds them into one comment with an "Also found in" list, so the team
  still gets one comment per rule but learns every place to fix.

### Skip:
- General bugs, security issues, performance problems (handled by other agents)
- Code that follows the rules correctly
- Rules whose path patterns don't match any changed file`;

        if (formatted) {
            return `${base}\n\n${formatted}`;
        }
        return base;
    }

    /**
     * Override user prompt: send full diffs + PR context.
     * PR-level rules need to see the full picture (e.g., "every PR must have tests").
     * File-level rules benefit from seeing the diff to understand what changed.
     */
    protected buildUserPrompt(input: ReviewAgentInput): string {
        const diffsSection =
            input.changedFiles
                ?.map((file) => {
                    const diff =
                        (file as any).patchWithLinesStr ??
                        (file as any).patch ??
                        '';
                    return `### ${file.filename}\n\`\`\`diff\n${diff}\n\`\`\``;
                })
                .join('\n\n') || 'No changed files provided.';

        const prDescription = input.prBody ? input.prBody : '';
        const prContextSection = input.prTitle
            ? `\n  <PRContext>Title: ${input.prTitle}\nDescription: ${prDescription || '(empty)'}</PRContext>`
            : '';

        // Commit list (oldest→newest) so commit-hygiene rules are judged
        // against real commit boundaries rather than inferred from the diff.
        const commits = input.commits ?? [];
        const commitsSection = commits.length
            ? `\n  <Commits>\n${commits
                  .map(
                      (c, i) =>
                          `    ${i + 1}. ${(c.sha || '').substring(0, 8)} ${
                              (c.message || '').split('\n')[0]
                          }`,
                  )
                  .join(
                      '\n',
                  )}\n    NOTE: The diff above may be an aggregate of these commits or only an incremental push (a subset). It is NOT a single commit. Use this list — not the diff or PR description — to judge commit-hygiene rules.\n  </Commits>`
            : '';

        return `<ReviewTask>${prContextSection}
  <Diffs>
${diffsSection}
  </Diffs>${commitsSection}

  <OutputFormat>
After investigating with tools, respond with ONLY a JSON block.
There are TWO formats depending on the rule scope:

**File-level rule violation** (scope: Per-file) — includes file, lines, and code:
\`\`\`json
{
  "ruleUuid": "1b2e3c4d-5678-90ab-cdef-1234567890ab",
  "relevantFile": "src/api/paginator.py",
  "language": "python",
  "suggestionContent": "Violates rule 'No console.log in production code': the function debugFoo leaves console.log calls that should have been removed before merging.",
  "existingCode": "console.log('user:', user);",
  "improvedCode": "logger.debug('user:', user);",
  "oneSentenceSummary": "Violates 'No console.log in production code'",
  "relevantLinesStart": 42,
  "relevantLinesEnd": 44
}
\`\`\`

**PR-level rule violation** (scope: Pull request level) — NO file, lines, or code:
\`\`\`json
{
  "ruleUuid": "9f8e7d6c-5432-10ba-fedc-0987654321ba",
  "suggestionContent": "Violates rule 'PRs touching the auth module require a test file': changes to src/auth/* landed without a matching src/auth/**.test.ts.",
  "oneSentenceSummary": "Violates 'PRs touching the auth module require a test file'"
}
\`\`\`

Full response structure:
\`\`\`json
{
  "reasoning": "Summary of which rules you checked and what you found",
  "suggestions": [ ...file-level and/or PR-level violations... ]
}
\`\`\`

CRITICAL — ruleUuid discipline:
- "ruleUuid" is MANDATORY on every suggestion. Copy it exactly from the "**UUID**: \`...\`" line of the Team Rules section above.
- You MUST NOT invent a UUID, leave it blank, or put a placeholder like "uuid-of-the-violated-rule".
- If you notice an issue in the code that is real but does NOT match any of the rules listed above (e.g. an XSS risk when no XSS rule was provided, or a generic bug), **DO NOT REPORT IT**. Discard it. A different agent handles bugs, security, and performance — your job is ONLY team rules compliance. Reporting something without a matching ruleUuid is an error.
- If no rule is violated, return an empty suggestions array.

Other format rules:
- For PR-level rules, do NOT include "relevantFile", "relevantLinesStart", "relevantLinesEnd", "existingCode", or "improvedCode".
- For file-level rules, ALL fields including file and lines are required.

If no violations found, respond with \`{"reasoning": "Checked all rules, no violations found", "suggestions": []}\`.
  </OutputFormat>

  <Rules>
    <Rule>Check EVERY rule against the diffs and use tools to investigate further if needed.</Rule>
    <Rule>For PR-level rules (e.g., "must have tests", "PR description requirements"), evaluate the PR as a whole — check the PR title, description, and the full list of changed files. Do NOT attach these to a specific file.</Rule>
    <Rule>For file-level rules, check the diff of each applicable file and report with file path and line numbers.</Rule>
    <Rule>A rule's Reference file is already inlined below it — read it there. There is no tool to fetch one.</Rule>
    <Rule>Only report actual violations — not code that follows the rules.</Rule>
    <Rule>Include the rule title in the suggestionContent so the team knows which rule was violated.</Rule>
    <Rule>If you spot a real issue that does NOT map to any listed rule, DROP IT. Your scope is only team rules. Other agents cover generic bugs, security, performance.</Rule>
    <Rule>Only flag lines that are present in the &lt;Diffs&gt; above. Any repository context inlined for you is context only — never report a violation whose evidence (existingCode / relevantLines) lies outside the diff hunks.</Rule>
    <Rule>Commit-hygiene rules (e.g. "don't mix mechanical and behavioral changes", "separate commits and call out which are mechanical") MUST be judged against the &lt;Commits&gt; list, NOT the aggregated diff or the PR description. Seeing several commits' changes together, or an incremental push that is purely mechanical, is NOT a violation — you are just viewing more than one commit at once, or a subset. This rule is HIGH-PRECISION and targets only WHOLESALE mechanical changes — project/file-wide reformatting, mass renames, or import re-sorting — that are bundled into the SAME commit as unrelated behavioral logic. The following are NOT violations and must NOT be reported: incidental comments or docstrings, local whitespace/indentation, and formatting that is a normal part of implementing the change in that commit; a commit that is entirely mechanical (e.g. "fix lint", "style: formatting"); or mechanical changes already isolated in their own commit. When in doubt, do NOT report.</Rule>
  </Rules>
</ReviewTask>`;
    }

    /**
     * Resolve each rule's `@file:` citations from the Context OS
     * (`contextReferenceId`), keyed by rule uuid, so the sharded judge sees the
     * authoritative convention instead of the bare marker. Uses the SAME loader
     * the PR-level path uses (handles same- and cross-repo via
     * `getRepositoryContentFile`). Empty when the loader isn't wired (unit
     * tests) or no rule carries a `contextReferenceId`. Best-effort: any
     * failure leaves the rules judged on their text alone.
     */
    private async loadContextOsReferences(
        rules: Partial<IKodyRule>[],
        input: ReviewAgentInput,
    ): Promise<RuleReferenceIndex> {
        if (!this.externalReferenceLoaderService) return new Map();
        // Pre-filter: only rules that actually cite an external reference reach
        // the loader, once per rule uuid — each resolution is an (uncached)
        // network round-trip, and every atom of a decomposed rule carries the
        // same contextReferenceId.
        const refRules = [
            ...new Map(
                rules
                    .filter((r) => r.contextReferenceId && r.uuid)
                    .map((r) => [r.uuid!, r] as const),
            ).values(),
        ];
        if (refRules.length === 0) return new Map();

        try {
            const analysisContext = {
                organizationAndTeamData: input.organizationAndTeamData,
                repository: input.repositoryId
                    ? {
                          id: input.repositoryId,
                          name:
                              input.repositoryFullName?.split('/').pop() ??
                              input.repositoryFullName,
                      }
                    : undefined,
                // `getRepositoryContentFile` fetches from `head.ref` (fallback
                // `base.ref`) and dereferences both objects — a bare `{ number }`
                // throws "Cannot read properties of undefined (reading 'ref')".
                // We only carry the base branch here (the reviewed head branch's
                // ref isn't on the agent input), so point both at it: reference
                // files are the established convention, which lives on the base
                // branch anyway.
                pullRequest: {
                    number: input.prNumber,
                    head: { ref: input.baseBranch },
                    base: { ref: input.baseBranch },
                },
            } as any;

            const { referencesMap, rulesWithoutFileReferences } =
                await this.externalReferenceLoaderService.loadReferencesForRules(
                    refRules,
                    analysisContext,
                );

            // Surface rules whose reference failed to resolve — otherwise the
            // judge-blind degradation is invisible (collectLoadedReferences logs
            // only on success, and the loader swallows per-rule fetch errors).
            const unresolved = findUnresolvedReferenceRules(
                refRules,
                referencesMap,
                rulesWithoutFileReferences,
            );
            if (unresolved.length > 0) {
                this.shardLogger.warn({
                    message: `[kody-rules-shard] ${unresolved.length} rule(s) with a contextReferenceId resolved ZERO references for PR#${input.prNumber}; judging those without their referenced file(s)`,
                    context: this.getIdentity().name,
                    metadata: {
                        organizationAndTeamData: input.organizationAndTeamData,
                        prNumber: input.prNumber,
                        ruleUuids: unresolved.map((r) => r.uuid),
                    },
                });
            }

            return collectLoadedReferences(referencesMap, {
                prRepository: {
                    id: input.repositoryId,
                    name: input.repositoryFullName?.split('/').pop(),
                    fullName: input.repositoryFullName,
                },
                logger: this.shardLogger,
                logMetadata: {
                    organizationAndTeamData: input.organizationAndTeamData,
                    prNumber: input.prNumber,
                },
            });
        } catch (err) {
            this.shardLogger.warn({
                message: `[kody-rules-shard] Context OS reference load failed for PR#${input.prNumber}; judging without external refs: ${err instanceof Error ? err.message : String(err)}`,
                context: this.getIdentity().name,
                metadata: {
                    organizationAndTeamData: input.organizationAndTeamData,
                    prNumber: input.prNumber,
                    err,
                },
            });
            return new Map();
        }
    }

    /**
     * Format Kody Rules into a structured prompt section.
     * Filters rules by path applicability to changed files.
     */
    private formatKodyRules(
        rules: Partial<IKodyRule>[],
        changedFiles: { filename: string }[],
    ): string {
        const changedPaths = changedFiles.map((f) => f.filename);

        const applicableRules = rules.filter((rule) => {
            // If no path pattern, rule applies to all files
            if (!rule.path) return true;

            // Check if any changed file matches the path pattern
            return changedPaths.some((filePath) =>
                this.matchesPathPattern(filePath, rule.path!),
            );
        });

        this.shardLogger.log({
            message: `[kody-rules-eval] ${applicableRules.length}/${rules.length} rule(s) selected for the kody-rules agent (${changedFiles.length} changed file(s))`,
            context: KodyRulesAgentProvider.name,
            metadata: {
                selectedRules: applicableRules.map((r) => ({
                    uuid: r.uuid,
                    title: r.title,
                    path: r.path,
                })),
                droppedByPath: rules.length - applicableRules.length,
            },
        });

        if (applicableRules.length === 0) return '';

        const formatted = applicableRules.map((rule, i) => {
            const parts = [
                `### Rule ${i + 1}: ${rule.title}`,
                `**UUID**: \`${rule.uuid}\``,
                `**Description**: ${rule.rule}`,
            ];

            if (rule.path) {
                parts.push(`**Applies to**: files matching \`${rule.path}\``);
            }

            if (rule.scope) {
                parts.push(
                    `**Scope**: ${rule.scope === KodyRulesScope.FILE ? 'Per-file' : 'Pull request level'}`,
                );
            }

            if (rule.examples && rule.examples.length > 0) {
                parts.push('**Examples**:');
                for (const ex of rule.examples) {
                    const label = ex.isCorrect ? 'Correct' : 'Incorrect';
                    parts.push(`- ${label}:\n\`\`\`\n${ex.snippet}\n\`\`\``);
                }
            }

            if (rule.sourcePath) {
                const anchor = rule.sourceAnchor
                    ? ` (section: ${rule.sourceAnchor})`
                    : '';
                // No tool hint here. The sharded judge already prints this
                // file's content with the rule, so pointing the model at a
                // fetch it cannot perform only invites it to pretend it did.
                parts.push(
                    `**Reference**: \`${rule.sourcePath}\`${anchor} — its content is inlined with this rule`,
                );
            }

            if (rule.extendedContext?.todo) {
                parts.push(
                    `**Additional context**: ${rule.extendedContext.todo}`,
                );
            }

            return parts.join('\n');
        });

        return `## Team Rules to Validate (${applicableRules.length} rules)\n\nCheck EVERY rule below against the changed code. Report violations only.\n\n${formatted.join('\n\n---\n\n')}`;
    }

    /**
     * Path pattern matching. Supports exact match, directory prefix, and
     * globs (`*`, `**`) via the shared minimatch-backed util.
     *
     * The hand-rolled regex we had before compiled `**\/*.ts` to
     * `.*\/[^/]*\.ts`, which required a `/` somewhere and silently missed
     * root-level files like `foo.ts` or `src/foo.ts`.
     */
    private matchesPathPattern(filePath: string, pattern: string): boolean {
        return fileMatchesRulePath(filePath, pattern);
    }
}

/**
 * Most actionable first: a skipped rule whose files failed for different
 * causes is reported under the one the team can do something about.
 */
const CAUSE_PRIORITY: RepoLookupCause[] = [
    'repository_access',
    'git_host_blocked',
    'sandbox_unavailable',
    'lookup_failed',
];

/** Skipped rules grouped by the one cause each is reported under. */
function groupSkippedByCause<R>(
    rules: R[],
    causesOf: (rule: R) => Set<RepoLookupCause>,
): Map<RepoLookupCause, R[]> {
    const grouped = new Map<RepoLookupCause, R[]>();
    for (const cause of CAUSE_PRIORITY) {
        const matching = rules.filter((rule) => {
            const causes = causesOf(rule);
            const first =
                CAUSE_PRIORITY.find((c) => causes.has(c)) ?? 'lookup_failed';
            return first === cause;
        });
        if (matching.length) grouped.set(cause, matching);
    }
    return grouped;
}

/** Input sizes for a slow-sync log: what the synchronous rule passes walk. */
function kodyRulesInputSize(
    rules: readonly unknown[],
    files: ReadonlyArray<{ patch?: string | null }> | undefined,
): Record<string, number> {
    let patchChars = 0;
    for (const file of files ?? []) patchChars += file?.patch?.length ?? 0;
    return { rules: rules.length, files: files?.length ?? 0, patchChars };
}
