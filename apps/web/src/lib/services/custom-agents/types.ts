/**
 * Mirrors the custom agent contract in
 * libs/core/infrastructure/config/types/general/codeReview.type.ts and the
 * report shapes of the /code-review/custom-agents endpoints (#2172).
 */

export type CustomAgentSeverity = "low" | "medium" | "high" | "critical";

/**
 * A CLI secret is write-only. A read always returns the mask as
 * `ciphertext`; sending the mask back keeps the stored value, and a new
 * value goes in `value`, which the server encrypts and never stores.
 */
export type CliToolSecret = {
    env: string;
    ciphertext?: string;
    value?: string;
};

export type CliToolConfig = {
    name: string;
    /** Pinned install command, e.g. `npm i -g ledgerctl@1.4.2`. */
    install: string;
    binary: string;
    /** argv must start with one of these; no shell is involved. */
    allowedPrefixes: string[];
    /** Markdown the agent reads to learn how to call the CLI. */
    usage: string;
    /** When true the CLI runs project code, so it never receives secrets. */
    runsProjectCode: boolean;
    secrets?: CliToolSecret[];
    allowedDomains: string[];
    timeoutSec?: number;
};

export type CustomAgentMcpTools = {
    integrationId: string;
    tools: string[];
};

export type CustomAgentPresentation = {
    tag: { color: string };
    format: "inline" | "single-comment";
    minSeverity?: CustomAgentSeverity;
    maxComments?: number;
    suggestedFix: "when-confident" | "never";
    writing?: string;
};

/** Mirrors customAgentPrConditionSchema on the backend (#2974). */
export type CustomAgentPrConditionField =
    "title" | "description" | "title-or-description" | "branch" | "label";

export type CustomAgentPrConditionOperator =
    "contains" | "starts-with" | "is-one-of";

export type CustomAgentPrCondition = {
    field: CustomAgentPrConditionField;
    operator: CustomAgentPrConditionOperator;
    values: string[];
};

export type CustomAgent = {
    runWhen?: "always" | "risk-found";
    /** Pull-request metadata the agent requires; every condition must match. */
    prConditions?: CustomAgentPrCondition[];
    id: string;
    name: string;
    enabled: boolean;
    instructions: string;
    scope: { include?: string[]; exclude?: string[] };
    tools: {
        astGrepConfig?: string;
        mcp?: CustomAgentMcpTools[];
        cli?: CliToolConfig[];
    };
    /** BYOK model ids; absent means the routing table decides. */
    models?: { run?: string };
    presentation: CustomAgentPresentation;
};

export const KNOWLEDGE_MAIN_REVIEW_TARGET = "main-review" as const;

export type KnowledgeLinkTarget =
    typeof KNOWLEDGE_MAIN_REVIEW_TARGET | { agentId: string };

export type KnowledgeItem = {
    /** A spec's path is a pattern (`openspec/changes/**`): nothing under it
     *  is loaded; the agent quotes the spec each pull request brings. */
    path: string;
    kind: "skill" | "doc" | "spec";
    /** Another connected repository (`owner/repo`); unset for the reviewed one. */
    repository?: string;
    /** Branch or tag of `repository`; unset reads its default branch. */
    ref?: string;
    linkedTo: KnowledgeLinkTarget[];
};

/** Where skills and docs are listed from: the reviewed repository, or
 *  another one at a branch or tag. */
export type KnowledgeSource = { repository?: string; ref?: string };

// ── /code-review/custom-agents/resolve ─────────────────────────────────────

type Section<T> =
    ({ status: "ok" } & T) | { status: "unavailable"; reason: string };

export type KnowledgeValidationIssue = {
    severity: "error" | "warning";
    message: string;
};

export type KnowledgeItemReport = {
    path: string;
    kind: KnowledgeItem["kind"];
    found: boolean;
    name?: string;
    description?: string;
    issues: KnowledgeValidationIssue[];
    tokens?: number;
    /** Specs: documents under the pattern on the branch. */
    documents?: number;
    linkedTo: KnowledgeLinkTarget[];
    /** The same file also feeds Kody Rules. */
    kodyRuleSource: boolean;
    /** Set for a skill or doc of another repository. */
    repository?: string;
    ref?: string;
    /** The branch it was checked on. */
    branch?: string;
};

export type KnowledgeCandidate = {
    path: string;
    kind: KnowledgeItem["kind"];
    /** Set by the screen for a file listed in another repository. */
    repository?: string;
    ref?: string;
    name?: string;
    description?: string;
    /** Set when the skill cannot be read as one (e.g. no frontmatter). */
    errors?: string[];
    kodyRuleSource: boolean;
};

export type KnowledgeTargetBudget = {
    /** `main-review` or `agent:<id>` (see `knowledgeTargetKey`). */
    target: string;
    skills: number;
    docs: number;
    docTokens: number;
    over: Array<"skills" | "docs" | "docTokens">;
};

export type ReadOnlyMcpIntegration = {
    integrationId: string;
    name: string;
    tools: Array<{ name: string; description?: string }>;
};

export type CustomAgentResolveReport = {
    repository: { id: string; name: string; branch: string };
    agentIssues: string[];
    astGrep: {
        ruleCount: number;
        ruleIds: string[];
        errors: string[];
        /** Set when the field names a rule file of the repository. */
        rulesPath?: string;
    };
    knowledge: Section<{
        items: KnowledgeItemReport[];
        budgets: KnowledgeTargetBudget[];
        candidates?: KnowledgeCandidate[];
        /** Where `candidates` were listed. */
        discoveredIn?: {
            repository?: string;
            branch: string;
            visibility?: "public" | "private";
            available: boolean;
            reason?: string;
        };
        /** Repositories linked to the reviewed one, offered first. */
        linkedRepositories?: string[];
        /** Every other repository connected to Kodus (selected in Git settings). */
        connectedRepositories?: string[];
        /** The provider could not list repositories. */
        listingFailed?: boolean;
        repositoryVisibility?: "public" | "private";
    }>;
    mcp: Section<{ integrations: ReadOnlyMcpIntegration[] }>;
};

// ── /code-review/custom-agents/try ─────────────────────────────────────────

export type CustomAgentTryFinding = {
    file: string;
    lineStart?: number;
    lineEnd?: number;
    severity?: string;
    kind?: "bug" | "convention";
    summary: string;
    body?: string;
    source?: { file: string; section?: string; quote: string };
    verdict: "kept" | "dropped" | "unverified";
    reason?: string;
    wouldPost: boolean;
    /** A kept finding's comment text, with the rule it cites. */
    comment?: string;
};

export type CustomAgentTryTrace = {
    /** "incomplete": the agent stopped before it finished looking. */
    status: "completed" | "incomplete" | "skipped" | "failed";
    reason?: string;
    models?: { run?: string };
    skillsOpened: Array<{ path: string; files?: string[] }>;
    toolCalls: Array<{
        tool: string;
        input?: string;
        outputPreview?: string;
        durationMs?: number;
        error?: string;
    }>;
    findings: CustomAgentTryFinding[];
    /** What the run lost, as a review reports it: no checkout, a CLI not
     *  installed, a skill or doc that could not be used. */
    warnings?: Array<{ kind: string; detail?: string }>;
    durationMs?: number;
};

// ── /code-review/custom-agents/status ──────────────────────────────────────

export type CustomAgentRunHealth = {
    /** Runs recorded in the window. */
    runs: number;
    /** Pull requests where a run failed or stopped short. */
    failedPullRequests: number;
    last: {
        status: "ran" | "failed" | "incomplete";
        /** `MODEL_NOT_FOUND (HTTP 404)`, or a stop reason like `max-steps`. */
        reason?: string;
        at: string;
        prNumber: number;
    };
    /** Runs in a row, from the newest, that failed or stopped short. */
    streak: number;
};

/** A file dropped findings cited as their rule while the agent does not
 *  follow it. */
export type CustomAgentUnfollowedCitation = {
    file: string;
    findings: number;
    pullRequests: number;
};

export type CustomAgentStatus = {
    agentId: string;
    pullRequests: number;
    posted: number;
    dropped: number;
    health?: CustomAgentRunHealth;
    unfollowedCitations?: CustomAgentUnfollowedCitation[];
};

export type CustomAgentsStatus = {
    windowDays: number;
    agents: CustomAgentStatus[];
    /** The runs could not be read: failures do not show. */
    runsUnavailable?: boolean;
};
