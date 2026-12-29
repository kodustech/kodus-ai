import { z } from 'zod';

import { BLOCKER_KINDS, BROWSER_REFUSALS, BUDGET_CAUSES, TIMEOUT_CAUSES, FINDING_INTENTS, FINDING_KINDS, MAX_RECIPE_CHANGED_PATHS, PARTLY_TESTED_CHECKS, RECIPE_CHANGED_PATH, RUN_TRIGGERS, SECURITY_VIOLATION_SIGNATURE, VERDICTS } from '@libs/runtime/contracts/enums';
import { CANNOT_PROVE_CAUSES, CHANGE_INTENT_MAX, type CannotProveCause, type DeclinedCause } from '@libs/runtime/contracts/run-plan';
import { KEPT_CHECK_SOURCE, KeptCheckOutcomeSchema, MAX_KEPT_CHECKS_PER_REPOSITORY } from '@libs/runtime/contracts/kept-check';
import { FILES_OF_OTHERS_SHOWN, OTHER_ENVIRONMENT_NAME_MAX } from '@libs/runtime/contracts/other-environments';
import { RepositoryAliasSchema } from '@libs/runtime/contracts/workspace';
import { BROWSER_STEP_KINDS } from '@libs/runtime/probe/probe.schema';
import { BootPhasesSchema, EXERCISED_LANGUAGES, EXERCISED_LINES_LIMITS, ExercisedResultSchema } from '@libs/runtime/protocol/messages';

import { BROWSER_REFUSAL_WORDS } from './browser-refusal-words';
import { LEAF_CHANGE_KINDS, LEAF_DESCRIBED_BY } from './leaf-changes';
import { DIAGNOSIS_CAUSES, DIAGNOSIS_NOTE_CODES } from './run-diagnosis';
import { RUN_STATES } from './run-state';
import { ReportProofSchema } from './side-outcome';
import { CommitShaSchema } from '@libs/runtime/contracts/commit-sha';

export { BLOCKER_KINDS, RUN_TRIGGERS };

// What the Runtime tells the product worker to say on the PR, as structured
// fields only (ADR-052). The product renders the comment, the replies and the
// check from these fields with its own wording and sanitizing; no prose of
// the agent or of the app reaches the PR through them.

const sha = CommitShaSchema;
const label = z.string().min(1).max(512);
const at = z.iso.datetime();

/**
 * The comment edited at each phase while the Run works (product screen 6). `queued` is posted when the Run is
 * enqueued, before its workflow starts (`startedAt` is then the request time); `booting` replaces it.
 * The index is the phase's place in the comment's order (commentOrderOf): keep `booting` at 1.
 */
export const COMMENT_PHASES = ['queued', 'booting', 'applying', 'testing', 'reporting'] as const;
export type CommentPhase = (typeof COMMENT_PHASES)[number];


/** Why a Run was skipped, when the product has to say it on the check (§3 table, screen 9). */
export const SKIP_REASONS = ['on_request_only', 'no_environment', 'bot_author', 'budget', 'rule_not_matched', 'stopped'] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];


/** What one side answered to the probe: an HTTP status, an exit code or, for a browser probe, how many of its steps passed. Never the body or the page. */
export const ObservedSchema = z.strictObject({
    status: z.number().int().min(100).max(599).optional(),
    exitCode: z.number().int().min(-1).max(255).optional(),
    transport: z.enum(['ok', 'lost']).optional(),
    /** A browser probe (ADR-071): the steps that passed of those the runner played. */
    browser: z
        .strictObject({ passed: z.number().int().min(0).max(100), total: z.number().int().min(1).max(100) })
        .refine((b) => b.passed <= b.total, { message: 'passed is at most total' })
        .optional(),
});
export type Observed = z.infer<typeof ObservedSchema>;

/**
 * How a browser step parts main and the PR: it passes on one side only, it
 * fails on both but not the same way, or it passes on both and what it read
 * (an expectText or getAttribute value) differs. The value itself never
 * reaches the report.
 */
export const BROWSER_STEP_DIFFERENCES = ['fails_on_pr', 'fails_on_main', 'fails_differently', 'value_differs'] as const;
export type BrowserStepDifference = (typeof BROWSER_STEP_DIFFERENCES)[number];

/** The first browser step the gate's difference rests on: its position, its kind and what it acts on, from the probe's step. */
export const ReportBrowserStepSchema = z.strictObject({
    /** 0-based, as the runner numbers steps; the comment shows it 1-based like the Run page. */
    index: z.number().int().min(0).max(99),
    kind: z.enum(BROWSER_STEP_KINDS),
    /** The selector, route, key or screenshot name of the probe's step (exercised.ts browserStepTargetOf), redacted. Never page text. */
    target: z.string().min(1).max(128).optional(),
    outcome: z.enum(BROWSER_STEP_DIFFERENCES),
});
export type ReportBrowserStep = z.infer<typeof ReportBrowserStepSchema>;

export const INTENDED_BY = ['diff', 'test', 'text', 'recovered'] as const;

/** The verdict source of a probe the intent author wrote (ProbeVerdict.source). */
export const INTENT_PROBE_SOURCE = 'intent' as const;

/**
 * What the intent oracle did on a Run (docs/runtime/intent-oracle.md):
 * `checked`, the intent author read the PR's text (its probes, possibly none,
 * ran); `no_stated_intent`, the PR has no description and links no task, so
 * only the base comparison ran; `off`, the org turned it off; `unavailable`,
 * the author's turn failed.
 */
export const INTENT_CHECK_STATES = ['checked', 'no_stated_intent', 'off', 'unavailable'] as const;
export type IntentCheckState = (typeof INTENT_CHECK_STATES)[number];

const intentText = (max: number) => z.string().min(1).max(max);
const intentSource = z.string().regex(/^(description|kody-summary|task:\S{1,256})$/);

/**
 * The intent oracle on the PR: each answer that breaks an assertion quoted
 * from the PR's text (the sentence, the request, what it expected and
 * received, values cut and redacted), how many assertions held, and each
 * difference the PR describes. The quote is the PR author's text, validated
 * as a substring of its source; the product renders every field as untrusted.
 */
export const ReportIntentSchema = z.strictObject({
    state: z.enum(INTENT_CHECK_STATES),
    assertions: z.number().int().min(0).max(1_000),
    held: z.number().int().min(0).max(1_000),
    /** Claims not counted in `assertions`: the app refused their request with 401/403 before the behavior they describe, and the probe was set aside for it. */
    authBlocked: z.number().int().min(0).max(1_000).optional(),
    mismatches: z
        .array(
            z.strictObject({
                probeId: z.string().min(1).max(128),
                request: intentText(256),
                quote: intentText(500),
                source: intentSource,
                assertion: intentText(200),
                expected: intentText(200),
                received: intentText(200),
            }),
        )
        .max(20),
    described: z.array(z.strictObject({ probeId: z.string().min(1).max(128), entryPoint: label, quote: intentText(500), source: intentSource })).max(20),
});
export type ReportIntent = z.infer<typeof ReportIntentSchema>;

/**
 * What a finding on an object or array field is about, leaf by leaf
 * (gate/leaf-changes.ts): the leaves no passed assertion reads (at most 5, the
 * rest counted), how many leaves a passed assertion does read, and the paths
 * those assertions read (`mentions`), so the comment can say what the
 * description covers without quoting it. Values are cleaned and cut to 200
 * characters, a secret-looking key is `[redacted]`. ADR-052: the comment
 * carries these few leaves, not the Response tab.
 */
export const ReportLeafChangesSchema = z.strictObject({
    undescribed: z
        .array(
            z.strictObject({
                path: z.string().min(1).max(256),
                kind: z.enum(LEAF_CHANGE_KINDS),
                base: z.string().max(200).optional(),
                pr: z.string().max(200).optional(),
            }),
        )
        .min(1)
        .max(5),
    /** The leaves a passed assertion or the diff describes, at most 5, each with what described it. */
    described: z
        .array(
            z.strictObject({
                path: z.string().min(1).max(256),
                kind: z.enum(LEAF_CHANGE_KINDS),
                base: z.string().max(200).optional(),
                pr: z.string().max(200).optional(),
                by: z.enum(LEAF_DESCRIBED_BY),
            }),
        )
        .max(5)
        .optional(),
    undescribedCount: z.number().int().min(1).max(10_000),
    describedCount: z.number().int().min(0).max(10_000),
    mentions: z.array(z.string().min(1).max(256)).max(5),
});
export type ReportLeafChanges = z.infer<typeof ReportLeafChangesSchema>;

/** The most further files one path names. */
export const REPORT_ALSO_VIA_MAX = 20;

/** One tested path: an entry point of the diff, the probe that exercised it and what each side did. */
export const ReportPathSchema = z.strictObject({
    entryPoint: label,
    probeId: z.string().min(1).max(128),
    /** What the probe sent, from its typed spec (`GET /api/health`), redacted. Never coverage: an `unmapped` path stays unmapped. */
    exercised: z.string().min(1).max(256).optional(),
    /** The changed file with no route of its own that this route reaches, by the agent's mapping (never coverage). */
    via: label.optional(),
    /** The other changed files the same request reaches, by the same mapping. */
    alsoVia: z.array(label).min(1).max(REPORT_ALSO_VIA_MAX).optional(),
    /**
     * What the probe checks, in the planner's words (its `purpose`), for a finding only: the comment names the
     * scenario with it. Model text, so the comment reduces it to plain words (render-runtime-comment.ts scenarioText).
     */
    scenario: z.string().min(1).max(160).optional(),
    /**
     * The requests that replay a finding, in order: the setup requests (its `given`, the last three) then the probe's
     * own, as the reproduction keeps them (redacted, bodies cut to 500). The comment's prompt to fix lists them.
     */
    replay: z
        .strictObject({
            requests: z
                .array(z.strictObject({ method: z.string().min(1).max(10), path: z.string().min(1).max(1_024), body: z.string().min(1).max(500).optional() }))
                .min(1)
                .max(4),
        })
        .optional(),
    verdict: z.enum(VERDICTS),
    findingKind: z.enum(FINDING_KINDS).optional(),
    intent: z.enum(FINDING_INTENTS).optional(),
    /** What shows an intended change: the PR's diff spells it out (gate/intended-change.ts), a test that existed on main expects it, or a sentence of the PR's own text asks for it (`intendedQuote`). */
    intendedBy: z.enum(INTENDED_BY).optional(),
    /** With `intendedBy: 'text'`: the sentence, found in that source by the worker. PR text: the comment escapes it. */
    intendedQuote: z.strictObject({ source: z.string().min(1).max(300), quote: z.string().min(1).max(500) }).optional(),
    base: ObservedSchema.optional(),
    pr: ObservedSchema.optional(),
    differingFields: z.array(z.string().min(1).max(128)).max(5).optional(),
    /** The first round after a reset that the gate set aside on a side because the app was cold: the verdict rests on the warm rounds. */
    coldStart: z
        .array(z.strictObject({ side: z.enum(['base', 'pr']), round: z.number().int().min(1).max(100) }))
        .max(2)
        .optional(),
    /** A finding on an object or array field: the leaves that differ, split by what the description reads. */
    leafChanges: ReportLeafChangesSchema.optional(),
    /** A browser probe: the first step where main and the PR part, when the gate's difference rests on a step. */
    browserStep: ReportBrowserStepSchema.optional(),
    /** A browser probe: the largest share of a screenshot's pixels that changed on the PR against main's, in percent with one decimal. Absent under the gate's threshold. */
    pixelDiffPercent: z.number().min(0).max(100).optional(),
    /** Product id of the review suggestion this path reproduces; the product resolves its comment. */
    suggestionId: z.string().min(1).max(128).optional(),
    /** A kept check (docs/runtime/kept-checks.md) or an intent probe (docs/runtime/intent-oracle.md) played this path; absent: the Run's plan. */
    source: z.enum([KEPT_CHECK_SOURCE, INTENT_PROBE_SOURCE]).optional(),
    keptCheckId: z.uuid().optional(),
    /**
     * The proved sides of this path (side-outcome.ts). Present on every path of a report built after the seal, even as `{}`;
     * absent on a stored legacy report, which renders as stored. A consistency check, not authentication (ADR-052).
     */
    proof: ReportProofSchema.optional(),
});
export type ReportPath = z.infer<typeof ReportPathSchema>;

/**
 * Why a boot blocker's paths were not tested, past its kind: the boot
 * outlived its wait (boot_timeout, kind resources, which is not a machine out
 * of resources), or it did because its builds ran with no cache, the cell
 * having evicted the environment's build state (build_state_evicted), or the
 * PR's images were still building from scratch when the wait ran out while the
 * base started from prepared images (pr_build_cold_timeout).
 */
export const BOOT_BLOCKER_CAUSES = ['boot_timeout', 'build_state_evicted', 'pr_build_cold_timeout'] as const;
export type BootBlockerCause = (typeof BOOT_BLOCKER_CAUSES)[number];

/**
 * Why the planner left an entry point with no probe (reason no_probe): a closed set, never the planner's text.
 * plan_failed: it produced no valid plan; planner_declined: it listed the entry point as one no request reaches;
 * explored_no_probe: it explored the base machine and still submitted no probe for it; no_probe_submitted: it
 * submitted a plan with no probe for it and explored nothing; validation_only: its probes were answered with the
 * same 4xx on both sides, so none got past validation to the changed code, and the Run has no measurement showing the changed lines ran;
 * target_not_exposed: the planner named a compose service and port, one the Run's machines booted, that serves the code under test
 * and that the recipe's services.expose does not list (carried with it as `unreachableTarget`, checked by the worker; the one-line fix is an expose entry).
 */
export const NO_PROBE_CAUSES = ['plan_failed', 'planner_declined', 'explored_no_probe', 'no_probe_submitted', 'validation_only', 'target_not_exposed', 'service_not_booted'] as const;
export type NoProbeCause = (typeof NO_PROBE_CAUSES)[number];

/**
 * Why the planner left an entry point with no probe, as a phrase a developer reads after "<entry point>:" (the PR comment).
 * Fixed text per cause, never the planner's words. The web's coverage rows say the same causes with their own prefix.
 */
export const NO_PROBE_CAUSE_WORDS: Record<NoProbeCause, string> = {
    plan_failed: 'Kody could not make a test plan for this Run',
    // The planner's own closed cause says more (DECLINED_CAUSE_WORDS); this is the line of a report that carries none.
    planner_declined: 'Kody could not test it',
    explored_no_probe: 'Kody explored the app but found no request that reaches it',
    no_probe_submitted: 'the test plan had no test for it',
    validation_only: 'its requests were refused the same way on both sides before the changed code ran',
    // Read only when the entry has no checked service and port (the schema allows it); the row with them says the exact recipe line.
    target_not_exposed: 'the service that serves it is not exposed in the recipe',
    // Read only when the entry has no checked service name (the schema allows it); the row with it names the service.
    service_not_booted: 'it belongs to a service this environment does not boot',
};

/**
 * Why the planner declined an entry point (reason no_probe, cause planner_declined), in the planner's own closed set
 * (run-plan.ts CANNOT_PROVE_CAUSES), as a phrase a developer reads after "<entry point>:". Fixed text, never the planner's words.
 * `other` is also what a report without the field says (an older Run, or a planner that gave no cause).
 */
export const DECLINED_CAUSE_WORDS: Record<CannotProveCause, string> = {
    no_request_reaches: 'Kody judged that no request can reach it',
    could_not_trace: 'Kody could not find the request that reaches it',
    needs_login: 'the request that reaches it needs a login and Kody had no Header / Token test account it could use for it (add or check one under Test Accounts & Auth on the environment page)',
    port_not_target: "Kody judged it is served on a port the environment's recipe does not expose",
    job_only: 'only a queue, a scheduled job, an LLM call or a webhook no service of the environment serves reaches it, so no probe can reach it from outside',
    other: 'Kody could not test it',
};

/** The phrase for an entry point with no probe: the planner's closed cause when the report carries it, else the cause's own line. */
export function noProbeWordsOf(u: { noProbeCause: NoProbeCause; declinedCause?: CannotProveCause }): string {
    return u.noProbeCause === 'planner_declined' && u.declinedCause ? DECLINED_CAUSE_WORDS[u.declinedCause] : NO_PROBE_CAUSE_WORDS[u.noProbeCause];
}

/**
 * The closed cause the plan gave `entryPoint` when it declined it. Several causes for one id (a plan that names it twice;
 * declinedCausesOf already keeps one): the first that is not `no_request_reaches`, as there, because the planner was not
 * sure no request reaches it. None: undefined.
 */
export function declinedCauseOf(causes: readonly DeclinedCause[] | undefined, entryPoint: string): CannotProveCause | undefined {
    const mine = (causes ?? []).filter((d) => d.entryPoint === entryPoint);
    return mine.find((d) => d.cause !== 'no_request_reaches')?.cause ?? mine[0]?.cause;
}

/**
 * Why a probe stayed inconclusive (reason inconclusive), when the cause is one the developer can fix: a closed set,
 * never the gate's text. not_authenticated: base and the PR both answered 401 or 403 to every round, so the request
 * never reached the handler and needs a credential (a test account or a probe role in the setup file); also a route main does not serve (404 or 405) that the PR refuses with 401 or 403 on every round. browser_not_played: the cell
 * could not play a browser round and named why (`browserRefusal`, BROWSER_REFUSAL_WORDS). probe_not_sent: the worker
 * could not prepare the probe planned for it on main (a role or the recipe's login it could not read, a given request
 * that did not answer 2xx), so it was never sent and nothing was compared; `probeNotSent` says what it could not prepare.
 * route_not_served: base and the PR both answered 404 or 405 to every round of a route the changed code declares, so
 * the app Kody booted does not serve it (a recipe that starts an older build or another app, or a path prefix the
 * probe missed); setting the environment up again or fixing the recipe's start command is the fix, not the PR.
 */
export const INCONCLUSIVE_CAUSES = ['not_authenticated', 'browser_not_played', 'probe_not_sent', 'route_not_served'] as const;
export type InconclusiveCause = (typeof INCONCLUSIVE_CAUSES)[number];

/** The longest `probeNotSent` an uncovered entry carries. */
export const PROBE_NOT_SENT_MAX_CHARS = 300;

export { BROWSER_REFUSAL_WORDS };

/** An entry point without sufficient evidence for success, and why. */
export const UncoveredSchema = z.strictObject({
    entryPoint: label,
    reason: z.enum(['no_probe', 'inconclusive', 'blocker', 'unverified', 'not_reached', 'pre_existing']),
    /** For no_probe: why the planner left it without one (NO_PROBE_CAUSES). */
    noProbeCause: z.enum(NO_PROBE_CAUSES).optional(),
    /** For no_probe with cause planner_declined: the planner's closed cause for declining it (CANNOT_PROVE_CAUSES). Absent: it gave none. */
    declinedCause: z.enum(CANNOT_PROVE_CAUSES).optional(),
    /** For target_not_exposed: the service and port to add to services.expose. Two checked fields, never the planner's text. */
    unreachableTarget: z.strictObject({ service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/), port: z.number().int().min(1).max(65_535) }).optional(),
    /** For service_not_booted: the compose service the changed file belongs to, which this environment does not boot. A checked name, never a path or file content. */
    notBootedService: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).optional(),
    /** For inconclusive: the cause the developer can act on (INCONCLUSIVE_CAUSES). */
    inconclusiveCause: z.enum(INCONCLUSIVE_CAUSES).optional(),
    /**
     * For inconclusive with cause not_authenticated: the probe role the refused probe carried (a name from the recipe or
     * Test Accounts, never a value). Present: Kody sent that account's credential and it was refused, so the fix is the
     * account, not adding one.
     */
    refusedRole: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional(),
    /** For inconclusive with cause browser_not_played: the category the cell named (BROWSER_REFUSALS). A closed word, never a URL. */
    browserRefusal: z.enum(BROWSER_REFUSALS).optional(),
    /**
     * For inconclusive with cause probe_not_sent: what the worker could not prepare, in its own words (probe-roles.ts,
     * given.ts). It names a role, a login field, a variable, a service or a given request, never a value; redacted and cut.
     */
    probeNotSent: z.string().min(1).max(PROBE_NOT_SENT_MAX_CHARS).optional(),
    /** For a blocker: its kind and, for missing_env, the variable name (never a value). */
    blocker: z
        .strictObject({
            kind: z.enum(BLOCKER_KINDS),
            name: z
                .string()
                .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
                .optional(),
            /** For other_repo: the member of the environment the recipe does not boot, whose PR this Run tests. */
            alias: RepositoryAliasSchema.optional(),
            /** For a boot blocker: what its kind alone does not say (BOOT_BLOCKER_CAUSES). */
            cause: z.enum(BOOT_BLOCKER_CAUSES).optional(),
        })
        .optional(),
});
export type Uncovered = z.infer<typeof UncoveredSchema>;

const lineCount = z.number().int().min(0).max(EXERCISED_LINES_LIMITS.files * EXERCISED_LINES_LIMITS.linesPerFile);
/**
 * Which changed lines ran (exercised-lines.ts): the sum over the measured
 * files, the threshold the verdict used, and the cell's answer per file.
 * Absent on Runs before it, or when the worker did not ask.
 */
export const ReportExercisedSchema = z.strictObject({
    summary: z.strictObject({
        exercised: lineCount,
        changed: lineCount,
        threshold: z.number().min(0).max(1),
        language: z.enum(EXERCISED_LANGUAGES).optional(),
        measured: z.boolean(),
        /** Not measured because the changed files' coverage mapped back to no source. */
        reason: z.literal('no_source_map').optional(),
    }),
    files: ExercisedResultSchema.shape.files,
});
export type ReportExercised = z.infer<typeof ReportExercisedSchema>;

const diagMs = z.number().int().min(0).max(86_400_000).optional();
/** The Run's diagnosis (run-diagnosis.ts): verdict, cause, fix and phase durations, derived from what the Run recorded. */
export const ReportDiagnosisSchema = z.strictObject({
    verdict: z.string().min(1).max(200),
    cause: z.enum(DIAGNOSIS_CAUSES),
    causeText: z.string().min(1).max(400),
    fix: z.string().min(1).max(400),
    phases: z.strictObject({ queueMs: diagMs, hostBootMs: diagMs, buildMs: diagMs, proofMs: diagMs }),
    notes: z.array(z.strictObject({ code: z.enum(DIAGNOSIS_NOTE_CODES), cause: z.string().min(1).max(400), fix: z.string().min(1).max(400) })).max(6),
});
export type ReportDiagnosis = z.infer<typeof ReportDiagnosisSchema>;

export const RuntimeRunReportSchema = z.strictObject({
    state: z.enum(RUN_STATES),
    verdictState: z.enum(['no_regressions', 'regression', 'partly_tested', 'could_not_boot', 'nothing_to_test']).optional(),
    headSha: sha,
    requestedAt: at,
    trigger: z.enum(RUN_TRIGGERS).optional(),
    /** Time from asking for the machines to both sides ready. */
    bootMs: z.number().int().min(0).max(86_400_000).optional(),
    paths: z.array(ReportPathSchema).max(100),
    uncovered: z.array(UncoveredSchema).max(100),
    blockedOutbound: z
        .array(z.strictObject({ host: z.string().min(1).max(253), port: z.number().int().min(1).max(65_535).optional() }))
        .max(20),
    dependencyChangeUntested: z.boolean().optional(),
    /**
     * The worker's decision that every entry point this partly tested Run left uncovered is one Kody judged no request
     * reaches (run-state.ts onlyUnreachableLeft, read with causes the report does not carry: a truncated diff, a
     * drawn-identity mismatch, more than 100 uncovered). The product's check is neutral only with it and its own
     * reading of the report agreeing. Absent: an older Runtime or another outcome.
     */
    unreachableOnly: z.literal(true).optional(),
    /**
     * The worker's decision that this partly tested Run left only changes a person confirms (run-state.ts onlyIntendedLeft),
     * read with holds the report does not carry (a truncated diff, a drawn-identity mismatch). The comment says "Tested" only
     * with it and its own reading of the report agreeing.
     */
    intendedOnly: z.literal(true).optional(),
    /** Probe and test commands the cells ran for this Run. */
    commands: z.number().int().min(0).max(100_000).optional(),
    machinesDestroyed: z.boolean().optional(),
    cellOwner: z.enum(['kodus', 'customer']).optional(),
    /** A canary crossed a boundary (ADR-043). */
    securityEvent: z.boolean().optional(),
    /** The cell saw one side's code exfiltrate (blocked security_violation): which side and the alert kind, never the host. */
    securityViolation: z.strictObject({ side: z.enum(['base', 'pr']), signature: z.string().regex(SECURITY_VIOLATION_SIGNATURE) }).optional(),
    skipReason: z.enum(SKIP_REASONS).optional(),
    /** errored: the LLM budget that was spent (contracts/enums.ts BUDGET_CAUSES). */
    budgetCause: z.enum(BUDGET_CAUSES).optional(),
    /** errored: the organization's model provider ran out of quota; `resetsAt` (ISO) is when it returns, when known. */
    providerQuota: z.strictObject({ resetsAt: z.string().datetime().optional() }).optional(),
    /** timed_out: waited for capacity or ran too long (contracts/enums.ts TIMEOUT_CAUSES); absent reads as ran too long. */
    timeoutCause: z.enum(TIMEOUT_CAUSES).optional(),
    /** could_not_boot: the base fails too, and the kind of the first blocker. */
    /** needsSetup: nothing failed to boot; the cell holds no prepared image of the environment, and the setup has to run again. */
    /** alias: the repository of a multi-repository environment that did not boot, when the blocker names one. */
    /** phases: where the boot was when it stopped, slowest first, the one it was in marked `running` (a timeout has no other trace). */
    /** cause: what the kind alone does not say (BOOT_BLOCKER_CAUSES: a boot that outlived its wait is kind resources); absent in older reports. */
    bootFailure: z
        .strictObject({
            failsOnBase: z.boolean(),
            kind: z.enum(BLOCKER_KINDS),
            needsSetup: z.boolean().optional(),
            alias: RepositoryAliasSchema.optional(),
            phases: BootPhasesSchema.optional(),
            cause: z.enum(BOOT_BLOCKER_CAUSES).optional(),
        })
        .optional(),
    /**
     * A side whose builds ran with no cache because the cell had evicted the
     * environment's build state to free disk (when: evictedAt); a new setup
     * restores it. Set whether or not that side then booted.
     */
    coldBuild: z.strictObject({ side: z.enum(['base', 'pr']), cause: z.literal('build_state_evicted'), evictedAt: at }).optional(),
    /**
     * One line of a failed boot's output, of the side that decided the Run:
     * the line the blocker catalog matched, else the last error line, redacted
     * by the cell and the worker. The only log excerpt the report carries; the
     * product shows it in one inline code span, cut, never as a block (ADR-052).
     */
    bootError: z
        .strictObject({
            side: z.enum(['base', 'pr']),
            line: z
                .string()
                .min(1)
                .max(300)
                .regex(/^[^\r\n]*$/),
        })
        .optional(),
    /**
     * nothing_to_test: the changed files a parser judged to change nothing that runs (only comments,
     * layout or documentation), so the comment can name them. Repository paths, never their content.
     */
    noRuntimeEffect: z.array(z.string().min(1).max(512)).min(1).max(20).optional(),
    /** Recipe files the PR changes whose PR copy the Run never boots (S-19): the base's are used (ADR-012), so the PR's were not tested. */
    recipeChangedInPr: z.array(z.string().regex(RECIPE_CHANGED_PATH)).min(1).max(MAX_RECIPE_CHANGED_PATHS).optional(),
    /** The PR is in this member repository of a multi-repository environment: its recipeChangedInPr were not applied (only the primary's recipe boots). */
    recipeChangedInMember: RepositoryAliasSchema.optional(),
    exercised: ReportExercisedSchema.optional(),
    /**
     * The repository's kept checks on this Run: how many were played, how many
     * failed, and each one that could not run as kept (stale, skipped,
     * inconclusive), so the owner sees it. Absent: the Run carried none.
     */
    keptChecks: z
        .strictObject({
            played: z.number().int().min(0).max(MAX_KEPT_CHECKS_PER_REPOSITORY),
            failed: z.number().int().min(0).max(MAX_KEPT_CHECKS_PER_REPOSITORY),
            notRun: z.array(KeptCheckOutcomeSchema).max(MAX_KEPT_CHECKS_PER_REPOSITORY),
        })
        .optional(),
    /**
     * The org's choice, when the Run was asked, for a partly tested Run with
     * something left to decide (contracts/enums.ts PARTLY_TESTED_CHECKS).
     * Absent: action_required, the default. The product's check follows it.
     */
    partlyTestedCheck: z.enum(PARTLY_TESTED_CHECKS).optional(),
    /**
     * The PR's machine did not boot while the base did, and the egress proxy
     * denied it these hosts, the base was not (the hub's record of the
     * proxy's refusals, never the PR's output). The check needs action
     * whatever the org chose: approve the host, then run again.
     */
    prEgressDenied: z.strictObject({ hosts: z.array(z.string().min(1).max(253)).min(1).max(5) }).optional(),
    /** The intent oracle (docs/runtime/intent-oracle.md); absent on Runs before it, an external finding's or a simulation's. */
    intent: ReportIntentSchema.optional(),
    /** Test accounts the Run's machines could not receive (names only): asking for an account would be wrong. The product ships before the worker that sends it. */
    undeliveredAccounts: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)).min(1).max(64).optional(),
    /**
     * Changed files no check of this Run covers, counted by the environment of the repository that tests them: they hold nothing
     * back here. Only a request that names them makes the worker send it, so the product already knows the field.
     */
    filesOfOtherEnvironments: z
        .array(z.strictObject({ environment: z.string().min(1).max(OTHER_ENVIRONMENT_NAME_MAX), files: z.number().int().min(1).max(501) }))
        .min(1)
        .max(FILES_OF_OTHERS_SHOWN)
        .optional(),
    /** Why the Run ended as it did and how to fix it; absent on Runs before it. */
    diagnosis: ReportDiagnosisSchema.optional(),
    /** What the test planner understood the PR to change, in one sentence of its own (the plan's `intent`, one line, cut); absent on Runs before it or when the planner wrote none. Untrusted text: the product shows it in a code span. */
    changeIntent: z.string().min(1).max(CHANGE_INTENT_MAX).regex(/^[^\r\n]*$/).optional(),
});
export type RuntimeRunReport = z.infer<typeof RuntimeRunReportSchema>;

/** The comment while the Run works: one phase, with what is known so far. */
export const RuntimeRunProgressSchema = z.strictObject({
    phase: z.enum(COMMENT_PHASES),
    requestedAt: at,
    startedAt: at,
    trigger: z.enum(RUN_TRIGGERS).optional(),
    bootMs: z.number().int().min(0).max(86_400_000).optional(),
    applyMs: z.number().int().min(0).max(86_400_000).optional(),
    tested: z.strictObject({ done: z.number().int().min(0).max(1_000), total: z.number().int().min(0).max(1_000) }).optional(),
    regressions: z.number().int().min(0).max(1_000).optional(),
    /**
     * What the phases took on this environment's recent Runs (the worker's
     * measure), so the comment can say "usually ~8 min" while a long phase
     * runs. Absent: no earlier Run to go by.
     */
    estimates: z
        .strictObject({
            bootMs: z.number().int().min(0).max(86_400_000).optional(),
            applyMs: z.number().int().min(0).max(86_400_000).optional(),
        })
        .optional(),
});
export type RuntimeRunProgress = z.infer<typeof RuntimeRunProgressSchema>;
