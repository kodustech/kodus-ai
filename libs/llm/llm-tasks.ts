/**
 * LLM task taxonomy + the routing-inheritance map — a ZERO-dependency leaf.
 *
 * This file intentionally imports nothing. It is the one place the backend
 * resolver AND the web routing UI both read the task set (`LLM_TASK` / `LlmTask`)
 * and the inheritance graph (`TASK_ROUTING_FALLBACK`) from, so the two never
 * drift by hand-copying. `byok-config.ts` re-exports these for the backend; the
 * web imports them straight from here. Keeping it import-free is what lets the
 * isolated `apps/web` production build bundle it without dragging the rest of
 * `libs/llm` (AI SDK, providers, kernel) into the web image — see
 * `docker/Dockerfile.web`, which copies just this leaf.
 */

/**
 * LLM task taxonomy for routing — the named source of truth for every
 * `resolveTaskSlot`/`resolveTaskModel` call. `as const` keeps the values plain
 * strings (so `routing.taskOverrides` keys, stored configs, and JSON still
 * match), while `LlmTask` is derived from it so the union can never drift from
 * the constant. Reference tasks as `LLM_TASK.codeReview`, not the bare literal.
 */
export const LLM_TASK = {
    codeReview: 'codeReview',
    /** Shared pre-review PR assessment. Inherits the org default when unset. */
    riskAssessment: 'riskAssessment',
    /** A heavy review (the generalist plus the M3 lenses), set in General
     *  settings or asked with `--heavy`. `codeReview` stays the Balanced review.
     *  Inherits the org default when unset, like every other task. */
    codeReviewHeavy: 'codeReviewHeavy',
    /** The Kody-Rules review agent (categoryLabel 'kody_rules') — enforcing the
     *  org's authored rules on a PR. A distinct workload from the defect-finding
     *  agents (bug/perf/security/generalist) that stay under `codeReview`, so it
     *  can run on a different (often cheaper) model. Inherits the org default
     *  when unset, like every other task. */
    kodyRulesReview: 'kodyRulesReview',
    /** Kody Rules work other than enforcing rules on a PR: learning rules from
     *  PR history and feedback, and the upkeep of a rule (reference detection,
     *  detector compilation, atoms, memory resolution, library
     *  recommendations), whether it runs when the rule is created, synced or
     *  remembered, or while a review prepares its rules. Inherits the org
     *  default when unset, like every other task. */
    ruleGeneration: 'ruleGeneration',
    /** The business-rules validation agent. Inherits the org default when unset. */
    businessValidation: 'businessValidation',
    prSummary: 'prSummary',
    conversation: 'conversation',
    /** A team-defined custom review agent finding issues (#2172). A per-agent
     *  `models.run` override wins over this task's routing. */
    customAgent: 'customAgent',
    /** The deep scan of a whole repository (#2451): its map, lenses,
     *  reproduction tests. A long agentic run, so a team may route it to a
     *  model of its own. Inherits the org default when unset. */
    securityScan: 'securityScan',
    /** The Kody Runtime agent (plan / intent turns) called through the product's
     *  LLM gateway (POST /internal/runtime/llm). The worker parses JSON out of
     *  the answer, so it needs a model that follows a structured-output format. */
    runtime: 'runtime',
} as const;

export type LlmTask = (typeof LLM_TASK)[keyof typeof LLM_TASK];

/**
 * Task → the task it inherits a routing target from when it has no explicit
 * `taskOverrides[task]`. Consumed by BOTH the backend resolver (StaticTaskStrategy)
 * and the frontend routing grid from this one bundle-safe leaf, so the
 * inheritance graph never drifts between them.
 *
 * INTENTIONALLY EMPTY — the routing model is FLAT: a task with no override of its
 * own inherits the org DEFAULT directly (routing.defaultModelId), never another
 * task's model. There is no task→task chaining ("Same as Code Review / Same as
 * Chat"); the UI shows every un-overridden agent as "Use default · <default>".
 *
 * Kept as an (empty) exported map, rather than deleted, so the resolver + UI keep
 * ONE seam to reintroduce a chain here if a future task ever needs one — add an
 * entry and both sides pick it up. No entry ⇒ inherit the default.
 */
export const TASK_ROUTING_FALLBACK: Partial<Record<LlmTask, LlmTask>> = {};
