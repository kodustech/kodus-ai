import type { LlmPaidBy } from './llm-spend';
import type { EnvironmentScope } from './environment-scope';
import type { SuiteCiEvent, SuiteCiPolicy } from '@libs/runtime/contracts/suite-ci-events';
import type { AuthoredFile } from '@libs/runtime/contracts/authored-files';
import type { KeptCheckOutcomeKind, KeptCheckProbe, KeptCheckStaleReason } from '@libs/runtime/contracts/kept-check';
import type { ProbeAssertions } from '@libs/runtime/contracts/probe-assertions';
import type { PreviewSecrets } from '@libs/runtime/contracts/preview';
import type { EnvironmentSetupRecord, RunListFilter, RunProjectionReader, RunScope, RunProjectionStore, RunStreamStore, RuntimeRunProjection, RuntimeRunRequested } from '@libs/runtime/run';
import type { AgentRunner } from '@libs/agent-harness/domain/contracts/agent.contract';
import type { Lesson } from '@libs/runtime/blockers/lessons';
import type { EnvironmentRepositoryRole, ForkPullRequestPolicy, PartlyTestedCheck, RecipeChangedPath } from '@libs/runtime/contracts/enums';
import type { MachineSizePreset } from '@libs/runtime/contracts/machine-size';
import { MAX_WORKSPACE_REPOSITORIES } from '@libs/runtime/contracts/workspace';
import type { S3EvidenceConfig } from '@libs/runtime/contracts/evidence-s3';
import type { RuntimeLlmBudgetLimits } from './budget';
import type { CellTopology } from '@libs/runtime/contracts/cell-token';
import type { MachineShapePool, RuntimeMachineSizePlan } from './machine-size-plan';
import type { CellHostPrice, RunClaimUsage } from './run-cost';
import type { RuntimeLlmSpendRow } from './llm-spend';
import type { MachineUnitPrices, UsageClaimRecord, UsageReportFilters, UsageRunRecord, UsageSandboxOperations } from './usage-report';
import type { RuntimeMachineUsageToday } from './machine-minutes-today';
import type { PoolPolicy, PoolUsage, RuntimePoolPlan } from './pool';
import type { RuntimeMode, TriggerRule } from './trigger-rules';

// Ports of the API side of the Runtime. The API reads the Runtime stores
// (projection, stream, Runtime Postgres) and never writes them; every write
// that changes Runtime state goes through the product outbox.

export const RUNTIME_RUN_PROJECTION_STORE = Symbol.for('RuntimeApi.RunProjectionStore');
export const RUNTIME_RUN_STREAM_STORE = Symbol.for('RuntimeApi.RunStreamStore');
export const RUNTIME_CELL_READER = Symbol.for('RuntimeApi.CellReader');
export const RUNTIME_SANDBOX_CELL_FACTS_READER = Symbol.for('RuntimeApi.SandboxCellFactsReader');
export const RUNTIME_MACHINE_GRANT_READER = Symbol.for('RuntimeApi.MachineGrantReader');
export const RUNTIME_CELL_TOKEN_READER = Symbol.for('RuntimeApi.CellTokenReader');
export const RUNTIME_ENVIRONMENT_READER = Symbol.for('RuntimeApi.EnvironmentReader');
export const RUNTIME_GIT_PORT = Symbol.for('RuntimeApi.GitPort');
export const RUNTIME_REPO_TOKEN_ISSUER = Symbol.for('RuntimeApi.RepoTokenIssuer');
export const RUNTIME_SOURCE_TARBALL_PORT = Symbol.for('RuntimeApi.SourceTarballPort');
export const RUNTIME_LLM_PROVIDER = Symbol.for('RuntimeApi.LlmProvider');
export const RUNTIME_LLM_USAGE_STORE = Symbol.for('RuntimeApi.LlmUsageStore');
export const RUNTIME_TEAM_REPOSITORIES = Symbol.for('RuntimeApi.TeamRepositories');
export const RUNTIME_SETTINGS_STORE = Symbol.for('RuntimeApi.SettingsStore');
export const RUNTIME_REVIEW_SETTINGS = Symbol.for('RuntimeApi.ReviewSettings');
export const RUNTIME_PRODUCT_ENVIRONMENT_STORE = Symbol.for('RuntimeApi.ProductEnvironments');
export const RUNTIME_ENVIRONMENT_REPOSITORY_STORE = Symbol.for('RuntimeApi.EnvironmentRepositories');
export const RUNTIME_ORG_REPOSITORIES = Symbol.for('RuntimeApi.OrgRepositories');
export const RUNTIME_EGRESS_READER = Symbol.for('RuntimeApi.EgressReader');
export const RUNTIME_CLAIM_USAGE_READER = Symbol.for('RuntimeApi.ClaimUsageReader');
export const RUNTIME_MACHINE_USAGE_READER = Symbol.for('RuntimeApi.MachineUsageReader');
export const RUNTIME_USAGE_REPORT_READER = Symbol.for('RuntimeApi.UsageReportReader');
export const RUNTIME_API_CONFIG = Symbol.for('RuntimeApi.Config');
export const RUNTIME_CLOCK = Symbol.for('RuntimeApi.Clock');

/**
 * What RUNTIME_RUN_PROJECTION_STORE gives the API: a reader. The API never
 * writes the projection (ADR-025), and the type says so.
 */
export type { RunProjectionReader, RunStreamStore, RuntimeRunProjection };

/**
 * The Run projection as the API's lists read it: `listSummaries` answers
 * what `list` does with only these fields of the report, so a list of 200
 * Runs never moves and parses 200 whole reports. A reader without it (the
 * in-memory one of the tests) is read with `list`.
 */
export type RunSummaryReader = RunProjectionReader & {
    /** `eachFields`: of each object of these report arrays (`findings`, `probes`), only these keys, so a count reads two keys and not the evidence. */
    listSummaries?(filter: RunListFilter, reportFields: readonly string[], eachFields?: RunReportEachFields): Promise<RuntimeRunProjection[]>;
    /** get() of one org's Run with only these report fields (none: its columns only). */
    getSummary?(runId: string, scope: RunScope, reportFields: readonly string[]): Promise<RuntimeRunProjection | null>;
};

/** Report arrays of the projection a summary may pick keys from, and the keys of each object it reads. */
export type RunReportEachFields = Partial<Record<'findings' | 'probes', readonly string[]>>;

/** `listSummaries` when the reader has it, else `list` (whole reports). */
export const listRunSummaries = (reader: RunSummaryReader, filter: RunListFilter, reportFields: readonly string[], eachFields?: RunReportEachFields) =>
    reader.listSummaries ? reader.listSummaries(filter, reportFields, eachFields) : reader.list(filter);
/** @deprecated the API holds a RunProjectionReader; the writer belongs to the runtime-worker. */
export type { RunProjectionStore };

export interface RuntimeApiConfig {
    /**
     * Ed25519 private key the API signs preview grants with
     * (API_RUNTIME_PREVIEW_GRANT_PRIVATE_KEY: PKCS8 PEM, or base64 of PKCS8 DER);
     * the preview edge verifies them with the public key. Absent: no grant.
     */
    previewGrantPrivateKey?: string;
    /** Dev only (API_RUNTIME_PREVIEW_PUBLIC_PORT): the local preview edge's port in the grant URL. */
    previewPublicPort?: number;
    /**
     * API_RUNTIME_PREVIEW_DOMAIN, as the worker reads it: previews are offered
     * (the Run page, the PR comment, the settings) only where it is set and
     * a grant key is, the "off until set" rule of decision 1.
     */
    previewDomain?: string;
    /** Trusted deployment origin advertised by the public A2A card; never request Host. */
    a2aBaseUrl?: string;
    /** HMAC secret of the Run token (API_RUNTIME_RUN_TOKEN_SECRET). */
    runTokenSecret?: string;
    /** HMAC secret shared with the evidence server (API_RUNTIME_EVIDENCE_SIGNING_SECRET). */
    evidenceSigningSecret?: string;
    /** Isolated origin of the evidence server (API_RUNTIME_EVIDENCE_BASE_URL). */
    evidenceBaseUrl?: string;
    /**
     * Origin the API itself reads the file store's evidence server on
     * (API_RUNTIME_EVIDENCE_SERVER_URL), when it differs from the one browsers get:
     * the worker's in-network address. Unset reads evidenceBaseUrl.
     */
    evidenceServerUrl?: string;
    evidenceTtlSeconds: number;
    /** API_RUNTIME_EVIDENCE_STORE: file (the worker's evidence server, HMAC URLs) or s3 (presigned GETs of the bucket). */
    evidenceStore?: 'file' | 's3';
    /** RUNTIME_EVIDENCE_S3_*, when the store is s3: a key that may only GetObject is enough. */
    evidenceS3?: S3EvidenceConfig;
    llmBudget: RuntimeLlmBudgetLimits;
    /** The plan's warm pool: default and ceiling per environment (RUNTIME_POOL_*). */
    pool: RuntimePoolPlan;
    /** The plan's machine size ceiling per environment (API_RUNTIME_MACHINE_SIZE_MAX). */
    machineSize: RuntimeMachineSizePlan;
    /** API_RUNTIME_SUITE_CI: the PR's own events ask for the repository's e2e suite (CI mode, docs/runtime/e2e-suites.md section 11). Off by default. */
    suiteCi?: boolean;
    /** Enable only after every Runtime worker accepts Git configuration and suite revision fields. */
    revisionCommands?: boolean;
    /** API_RUNTIME_ASKED_RUNS_PER_PR_DAY: Runs asked by hand on one PR and environment in 24 hours (domain/trigger-rules.ts); unset, the default. */
    askedRunsPerPrDay?: number;
    /** Kodus on-call users: global stop and managed cells (API_RUNTIME_ONCALL_USER_IDS). */
    oncallUserIds: string[];
    /** Extra denylist entries on top of the Kodus default (API_RUNTIME_EGRESS_DENYLIST). */
    egressDenylist: string[];
    /** Long-poll wait of the stream route. */
    streamLongPollMs: number;
    streamPollIntervalMs: number;
    /**
     * Key that seals the repo and Run tokens the product hands the Runtime
     * (API_RUNTIME_SECRET_SEAL_KEY, 32 bytes as hex or base64; sealed-secret.ts).
     * Without it nothing that carries a token is enqueued.
     */
    secretSealKey?: string;
    /** API_RUNTIME_STREAM_STORE: postgres (default, read with runtimeDatabaseReadUrl) or file (API_RUNTIME_STREAM_DIR). */
    streamStore?: 'file' | 'postgres';
    /** Where the file Run streams live (API_RUNTIME_STREAM_DIR). */
    streamDir?: string;
    /** Read-only URL of the Runtime Postgres (API_RUNTIME_DATABASE_READ_URL). */
    runtimeDatabaseReadUrl?: string;
    /**
     * The host of each Kodus-managed shared cell, by cellId (API_RUNTIME_CELL_PRICES):
     * what prices a Run's held memory on it (run-cost.ts). A cell absent here is not priced.
     */
    cellPrices?: Record<string, CellHostPrice>;
    /**
     * What one GB·min and one vCPU·min of machine time cost
     * (API_RUNTIME_MACHINE_USD_PER_GB_MINUTE, API_RUNTIME_MACHINE_USD_PER_VCPU_MINUTE);
     * 0, the default, is "no price set" and the usage report prices nothing with it.
     */
    machineUnitPrices?: MachineUnitPrices;
    /** The org's machine minutes per UTC day the hub admits (API_RUNTIME_MACHINE_MINUTES_PER_ORG_DAY, the same value as the hub's RUNTIME_MACHINE_MINUTES_PER_ORG_DAY); 0 = unlimited. */
    machineMinutesPerOrgDay?: number;
    /**
     * The worker's default exercised-lines threshold (API_RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT, the same value as
     * the worker's RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT), 0..100: only shown here as the default an org that set none gets; the worker applies it.
     */
    exercisedLinesThresholdPercent?: number;
}

export type Clock = () => Date;

export interface RuntimeCell {
    cellId: string;
    /** Display name; the managed fleet shows as "Kodus cloud". */
    name?: string;
    organizationId: string | null;
    /** `kodus` = managed cell (on-call only); `customer` = registered by the org. */
    owner: 'kodus' | 'customer';
    topology: CellTopology | 'managed';
    status: 'connected' | 'disconnected' | 'revoked';
    certificateSerial?: string;
    certificateExpiresAt?: string;
    lastHeartbeatAt?: string;
    registeredAt?: string;
}

/** What one connected cell's hello and heartbeat said (runtime_cell_sessions); null for a fact the cell never sent. */
export interface SandboxCellFactsRow {
    cellId: string;
    allocatableMb: number | null;
    sandboxMemoryMb: number | null;
    sandboxCpus: number | null;
    /** The warm pool of blank sandboxes the heartbeat reported; null for a cell older than the field. */
    poolTarget: number | null;
    poolReady: number | null;
}

/** The self-hosted install's live cells, for the sandbox capacity screen. */
export interface SandboxCellFactsReader {
    /** Cells of this install (owner other than kodus) with a live session and a heartbeat in the last two minutes. */
    liveCells(): Promise<SandboxCellFactsRow[]>;
}

/**
 * The VM shapes the installation serves an org, from the Runtime database (read-only): every perRun pool the org may use (its
 * own, or a Kodus pool whose admission does not leave it out), not cordoned, with the preset its class's shape is and the
 * hosts its account holds awake at once.
 */
export interface RuntimeMachineGrantFacts {
    pools: MachineShapePool[];
    /** The org registered cells of its own (not revoked): its environments run on its hosts. */
    ownCells: boolean;
}

export interface RuntimeMachineGrantReader {
    factsFor(organizationId: string): Promise<RuntimeMachineGrantFacts>;
}

export interface RuntimeCellReader {
    /** Cells of the org (customer cells only; managed cells are on-call business). */
    listByOrganization(organizationId: string): Promise<RuntimeCell[]>;
    /** The managed cells (owner `kodus`, not revoked): shared by every org, shown only as one aggregate. */
    listManaged(): Promise<RuntimeCell[]>;
    get(cellId: string): Promise<RuntimeCell | null>;
}

/** A registration token as the Runtime stores it: its hash (the id), never the token. */
export interface RuntimeCellTokenRow {
    tokenHash: string;
    organizationId: string;
    topology: CellTopology;
    issuedBy: string;
    issuedAt: string;
    expiresAt: string;
    usedAt?: string;
    revokedAt?: string;
}

/** runtime_cell_tokens, read-only (the Runtime writes it; the API revokes through the outbox). */
export interface RuntimeCellTokenReader {
    /** The org's tokens issued since `since`, newest first. */
    listByOrganization(organizationId: string, since: Date): Promise<RuntimeCellTokenRow[]>;
    get(tokenHash: string): Promise<RuntimeCellTokenRow | null>;
}

export interface RuntimeEnvironmentRef {
    servingRecipe?: Pick<EnvironmentSetupRecord, 'sha' | 'recipe'>;
    setupKey?: string;
    configurationRevision?: string;
    environmentId: string;
    organizationId: string;
    teamId: string;
    repositoryId: string;
    /** Current image and exposed services, when the reader knows them. */
    imageId?: string;
    expose?: RuntimeRunRequested['environment']['expose'];
    /** The compose services the serving setup recorded, with where their code lives; absent on an older setup. */
    services?: RuntimeRunRequested['environment']['services'];
}

export interface RuntimeEnvironmentReader {
    /** The environment of that org, or null (another org's environment reads as absent). */
    get(organizationId: string, environmentId: string): Promise<RuntimeEnvironmentRef | null>;
}

export interface OrgTeam {
    organizationId: string;
    teamId: string;
}

/** What the Git API says about a PR right now (ADR-057): every trigger decision reads this, never the webhook. */
export interface PullRequestHead {
    mergeSha?: string;
    mergePending?: boolean;
    changedFilesCount?: number;
    headSha: string;
    baseSha: string;
    /** The native PR target ref, when the Git API answers it; never the repo default. */
    baseBranch?: string;
    /** The branch the PR comes from, when the Git API answers it: what a paired repository's PR is found by. */
    headBranch?: string;
    /** The PR's title as the Git API answers it: the author's untrusted text, at most the Run request's 1024. */
    title?: string;
    /** The PR's description as the Git API answers it: the author's untrusted text, at most the Run request's 65,536. */
    description?: string;
    fork: boolean;
    authorId?: string;
    authorLogin?: string;
    /** The author is a bot account (a GitHub App, `[bot]`), when the platform says so. */
    authorIsBot?: boolean;
    state?: 'open' | 'closed' | 'merged';
    /** Undefined when the platform did not answer it. */
    draft?: boolean;
    /** Live labels; undefined when the platform has none or did not answer. */
    labels?: string[];
}

/** A task the PR links, as a connected tracker returned it: the author's or the team's untrusted text. */
export interface LinkedTask {
    source: string;
    id: string;
    title?: string;
    body: string;
}

/**
 * The tasks a PR links (the reference in its title, branch or description) that
 * a connected tracker confirms. It reads, never searches, and never calls a model.
 */
export interface RuntimeLinkedTasksReader {
    read(input: OrgTeam & { repositoryName: string; title?: string; headBranch?: string; description?: string }): Promise<LinkedTask[]>;
}
export const RUNTIME_LINKED_TASKS = Symbol.for('RuntimeApi.LinkedTasks');

/**
 * An open pull request as a platform's listing gives it. `updatedAt` is the
 * PR's last change of any kind (a push, a comment, a label): never earlier
 * than the push of its head, so a PR not updated since a time had its head
 * pushed before it.
 */
export interface OpenPullRequestSummary {
    baseSha?: string;
    number: number;
    headSha: string;
    draft?: boolean;
    /** ISO time; absent when the listing does not say. */
    updatedAt?: string;
}

/** The PR's diff as the Git API gave it, and whether the product had to cut it. */
export interface PullRequestDiff {
    files: RuntimeRunRequested['diff'];
    /** Files or bytes past the caps were left out (the Run is partly tested at best). */
    truncated: boolean;
    /** Root `.kodus/` files the PR changes, from the whole file list before any cut: the worker picks the recipe among them (S-19). */
    recipeFiles?: RecipeChangedPath[];
    /** The files the PR removes, a rename's old path included, from the whole file list before any cut; absent when it removes none. */
    removedFiles?: string[];
}

export interface GitIdentity {
    id?: string;
    login?: string;
}

/** Everything the Runtime needs from the Git API, read by the product (ADR-057: never the webhook payload). */
export interface RuntimeGitPort {
    getPullRequestHead(input: OrgTeam & { repositoryId: string; repositoryName: string; prNumber: number }): Promise<PullRequestHead | null>;
    getPullRequestDiff(
        input: OrgTeam & { repositoryId: string; repositoryName: string; prNumber: number; headSha: string; baseSha?: string },
    ): Promise<PullRequestDiff>;
    /** The Git identity of a Kodus user, or null when it cannot be told. */
    resolveGitIdentity(input: OrgTeam & { userId: string; email?: string }): Promise<GitIdentity | null>;
    /** true/false from the Git API; undefined when the platform cannot say (which denies). */
    userCanWrite(input: OrgTeam & { repositoryId: string; repositoryName: string; identity: GitIdentity }): Promise<boolean | undefined>;
    /** Whether the Git identity belongs to the org of the integration; undefined when the platform cannot say (which denies). */
    isOrganizationMember(input: OrgTeam & { identity: GitIdentity }): Promise<boolean | undefined>;
    /**
     * Whether the PR holds this comment, written by this identity, as a Runtime command: a webhook may not be signed,
     * so who asked is read back from the Git API. undefined when the platform cannot say (which denies).
     */
    isCommandByIdentity(
        input: OrgTeam & { repositoryId: string; repositoryName: string; prNumber: number; commentId: string; identity: GitIdentity },
    ): Promise<boolean | undefined>;
    /**
     * The newest open, non-fork pull request of the repository whose source
     * branch is `branch`, with its shas, or null when there is none: the PR a
     * paired repository of a multi-repository Run boots (pair_branches).
     */
    findOpenPullRequestByBranch?(
        input: OrgTeam & { repositoryId: string; repositoryName: string; branch: string },
    ): Promise<{ number: number; headSha: string; baseSha: string } | null>;
    /**
     * Every open pull request of the repository with its head, from one
     * listing call (the lost-webhook reconciler). `unsupported_platform` when
     * this platform's listing does not give a full head SHA. A PR the listing
     * gives no full SHA for is left out, never guessed.
     */
    listOpenPullRequests?(
        input: OrgTeam & { repositoryId: string; repositoryName: string; integrationId?: string },
    ): Promise<OpenPullRequestSummary[] | 'unsupported_platform'>;
    /**
     * How the PR's head stands against `main` (the commit the environment's template was built from) by the platform's compare
     * API: the true merge base and how many commits `main` has that the head does not (the drift, counted by the platform, never
     * listed). `unsupported_platform` when this platform has no compare here; null when the commits are not there. Throws on a Git API failure.
     */
    compareWithMain?(
        input: OrgTeam & { repositoryId: string; repositoryName: string; main: string; head: string },
    ): Promise<{ mergeBase: string; behindBy: number } | null | 'unsupported_platform'>;
    /** The last commits that changed `path`, newest first, up to `sha`. `unsupported_platform` when this platform cannot say. Throws on a Git API failure. */
    listFileCommits?(
        input: OrgTeam & { repositoryId: string; repositoryName: string; path: string; sha: string; limit: number },
    ): Promise<Array<{ sha: string; date?: string; message: string }> | null | 'unsupported_platform'>;
    /**
     * An "eyes" reaction on the PR comment that asked for a Run, so the asker sees it was heard. A platform without comment
     * reactions (Bitbucket, Azure Repos) does nothing. May throw; the caller treats it as best effort.
     */
    acknowledgeComment?(input: OrgTeam & { repositoryId: string; repositoryName: string; prNumber: number; commentId: string }): Promise<void>;
    /** Resolve the default branch for setup, or an explicit configuration branch, to its current SHA. */
    getDefaultBranchHead(input: OrgTeam & { repositoryId: string; repositoryName: string; integrationId?: string; branch?: string }): Promise<DefaultBranchHead>;
    /**
     * One file at an exact commit: its text, null when it is not there, or
     * `unsupported_platform` when this platform cannot read it here. Throws on
     * a Git API failure or a file larger than maxBytes.
     */
    readFileAtCommit(
        input: OrgTeam & { repositoryId: string; repositoryName: string; integrationId?: string; path: string; sha: string; maxBytes: number },
    ): Promise<string | null | 'unsupported_platform'>;
    /**
     * The commit the submodule gitlink at `path` pins in commit `sha`, null when that path is not a submodule there, and
     * `unsupported_platform` when this platform cannot read it here. Throws on a Git API failure.
     */
    readSubmoduleAtCommit?(input: OrgTeam & { repositoryId: string; repositoryName: string; path: string; sha: string }): Promise<{ sha: string } | null | 'unsupported_platform'>;
    /**
     * Several files at one commit, each answered as readFileAtCommit would
     * (text, null when not there), in as few Git API calls as the platform
     * allows (GitHub: one GraphQL query per 50 files). `unsupported_platform`
     * when this platform cannot read a file at a commit. Throws on a Git API
     * failure or a file larger than maxBytes.
     */
    readFilesAtCommit?(
        input: OrgTeam & {
            repositoryId: string;
            repositoryName: string;
            paths: string[];
            sha: string;
            maxBytes: number;
            /** Counts the files read one call each because the batch did not settle them (a platform with no batch read): the caller bounds its reads by it. */
            singleReads?: { count: number };
        },
    ): Promise<Map<string, string | null> | 'unsupported_platform'>;
    /**
     * Every file path of the repository at an exact commit, from the
     * integration's tree API (Kody's recipe author lists directories from it).
     * `unsupported_platform` when this platform cannot list a commit here.
     * Throws on a Git API failure, never answers a failed listing as empty.
     */
    listFilesAtCommit?(
        input: OrgTeam & { repositoryId: string; repositoryName: string; sha: string },
    ): Promise<string[] | 'unsupported_platform'>;
    /**
     * As listFilesAtCommit, with each file's size in bytes (-1 when the platform's tree does not say): the e2e suite's spec
     * files on main, weighed for the shards without a host (libs/runtime/suite mainSpecsOfTree).
     */
    listFileSizesAtCommit?(
        input: OrgTeam & { repositoryId: string; repositoryName: string; sha: string },
    ): Promise<Array<{ path: string; size: number }> | 'unsupported_platform'>;
    /**
     * Opens a PR from a new branch off `baseBranch` with these files (a recipe
     * fix, ADR-015: the recipe only changes by a PR). Null when the platform
     * refused it.
     */
    openPullRequestWithFiles?(
        input: OrgTeam & {
            repositoryId: string;
            repositoryName: string;
            baseBranch: string;
            branch: string;
            title: string;
            body: string;
            commitMessage: string;
            files: { path: string; content: string }[];
        },
    ): Promise<{ number: number; url: string } | null>;
    /**
     * Whether the integration's own credential reads the repository at all, as
     * the provider answers it: `denied` when it refused (a removed or suspended
     * GitHub App, a revoked token, a repository the connection no longer
     * reaches), `unknown` when it cannot say. Asked only when a PR read came
     * back empty, to tell a broken connection from a PR that is not there.
     */
    repositoryReadAccess?(input: OrgTeam & { repositoryId: string; repositoryName: string }): Promise<'ok' | 'denied' | 'unknown'>;
}

/**
 * Why the product's Git connection cannot serve the Runtime a repository. No
 * retry changes it; an admin does. `repository_unreachable`: the connection
 * cannot reach the repository (on GitHub, the App was removed, suspended or
 * never installed, or no credential is stored for the connection).
 * `pat_connection`: no longer issued (a PAT connection now gets a source
 * ticket); kept so recorded skips still render.
 */
export type RepositoryAccessProblem = 'repository_unreachable' | 'pat_connection';

/** A repository the Git connection cannot serve the Runtime; carried as the cause of the issuer's HTTP error. */
export class RepositoryAccessRefusedError extends Error {
    override readonly name = 'RepositoryAccessRefusedError';

    constructor(
        readonly problem: RepositoryAccessProblem,
        message: string,
    ) {
        super(message);
    }
}

/** The access problem an error carries, itself or as a cause, or undefined when it carries none. */
export function repositoryAccessProblemOf(error: unknown): RepositoryAccessProblem | undefined {
    let current: unknown = error;
    for (let depth = 0; current && depth < 3; depth++) {
        if (current instanceof RepositoryAccessRefusedError) return current.problem;
        current = (current as { cause?: unknown }).cause;
    }
    return undefined;
}

export type DefaultBranchHead =
    | { status: 'ok'; branch: string; sha: string }
    /** The repository or its default branch is not there (an empty repo). */
    | { status: 'not_found' }
    /** The platform integration has no way to read it (no getDefaultBranchHead). */
    | { status: 'unsupported_platform'; platform: string | null };

/** Download token for one repo, contents:read, 1 h (ADR-002, ADR-052); never the cached installation token. */
export interface RuntimeRepoTokenIssuer {
    /**
     * The token the cell downloads with: a one-repo installation token, or for
     * an org connected with a PAT a source ticket (`run/source-ticket.ts`),
     * never the PAT.
     */
    issue(input: OrgTeam & { repositoryId: string; repositoryName: string; checkout?: RepoCheckout }): Promise<string>;
    /** `count` tokens of `issue`, each its own, for the claims of one suite: what the commits say of the submodules is read once. */
    issueMany?(input: OrgTeam & { repositoryId: string; repositoryName: string; checkout?: RepoCheckout }, count: number): Promise<string[]>;
    /**
     * A token for a git submodule's repository, named by owner/name (application/submodule-tokens.ts): GitHub App
     * installations only. Throws naming the repository and the path when the App does not reach it.
     */
    issueForSubmodule?(input: OrgTeam & { repositoryId: string; repositoryName: string; fullName: string; path: string }): Promise<string>;
}

/**
 * The commits a download token will fetch and where the recipe they boot comes from, so the issuer bundles the tokens of the
 * submodules it lists (application/submodule-tokens.ts). Absent: the repository's token alone.
 */
export interface RepoCheckout {
    /** The repository commits the token will fetch (a pooled suite token: main and the PR head). */
    commits: readonly string[];
    /** The submodule paths, when the caller already parsed the recipe. */
    submodules?: readonly string[];
    /** The environment whose serving setup's recipe decides, when `setup` is not passed. */
    environmentId?: string;
    /**
     * The environment's setup: `sha` is the setup commit on the default branch, the only commit whose recipe and .gitmodules
     * say which submodules there are and which repository each one is (the other commits give only their pins); `recipe` is
     * the recipe it booted. Absent, without `sha`, or with a `state` other than active (and no active serving setup for
     * `environmentId`): no submodule token.
     */
    setup?: { sha?: string; state?: string; recipe?: { state?: string; content?: string; origin?: string } | null } | null;
}

/** The Git connection a source comes from: with the ticket's org, team and repository, the parts of its source scope (`sourceScope`). */
export interface SourceConnection {
    integrationId: string;
    /** The platform's lower-case name (github, gitlab, azure_repos, bitbucket, forgejo). */
    platform: string;
    /** The connection's API host: api.github.com or the GHES host. */
    apiHost: string;
}

/** What the forge answered for a commit's tarball: the stream and the connection it came from, or why there is none. */
export type SourceTarballAnswer =
    /** `format`: tar.gz, or zip where the platform serves no tarball (Azure Repos); the cell reads either. */
    | { kind: 'ok'; body: ReadableStream<Uint8Array>; contentLength?: number; format?: 'tar.gz' | 'zip'; connection: SourceConnection }
    | { kind: 'not_found' }
    | { kind: 'refused' }
    | { kind: 'failed' };

/** Whether the connection would serve the repository, read from the product only (the forge is not called). */
export type SourceAuthorizeAnswer =
    | { kind: 'ok'; connection: SourceConnection }
    | { kind: 'refused' }
    | { kind: 'failed' };

/**
 * The forge's own signed archive URL of one commit (`link`, GitHub's codeload URL, checked against SOURCE_LINK_URL_PATTERN
 * and the commit), or why there is none: `none` (the connection has no such URL; the worker stages the archive as before),
 * `refused` / `failed` as for open. `url` is a secret for its few minutes: never logged, stored or put in an error.
 */
export type SourceLinkAnswer =
    | { kind: 'link'; url: string; connection: SourceConnection }
    | { kind: 'none'; reason: string }
    | { kind: 'refused' }
    | { kind: 'failed' };

/** The forge's tarball of one commit, downloaded with the org's credential, which stays in the product. */
export interface RuntimeSourceTarballPort {
    /** The same checks as `open`, then the forge's signed archive URL instead of the bytes, when the forge has one. */
    link(input: OrgTeam & { repositoryId: string; repositoryName: string; sha: string; signal?: AbortSignal }): Promise<SourceLinkAnswer>;
    /** The same checks as `open` (the Git connection of that org and team, repository listed by id), without calling the forge. */
    authorize(input: OrgTeam & { repositoryId: string; repositoryName: string }): Promise<SourceAuthorizeAnswer>;
    open(input: OrgTeam & { repositoryId: string; repositoryName: string; sha: string; signal?: AbortSignal }): Promise<SourceTarballAnswer>;
}

export interface RuntimeLlmMessage {
    role: 'system' | 'user' | 'assistant';
    content: string;
}

export interface RuntimeLlmCompletion {
    text: string;
    /**
     * What the provider reported; absent when it reported nothing (the gateway then keeps the reservation).
     * Cache tokens are part of inputTokens (ai@7 normalizes them so).
     */
    usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };
    /** The model that answered, so the Run's cost is priced by it. */
    model?: string;
}

/** The provider call of the gateway (LLM.run with the org slot); tests use a fake. */
export interface RuntimeLlmProvider {
    complete(input: {
        organizationId: string;
        teamId: string;
        runId: string;
        repositoryId: string;
        prNumber: number;
        task: string;
        messages: RuntimeLlmMessage[];
        maxOutputTokens?: number;
    }): Promise<RuntimeLlmCompletion>;
}

export interface RuntimeLlmUsageRecord {
    runId: string;
    organizationId: string;
    repositoryId: string;
    prNumber: number;
    task: string;
    inputTokens: number;
    outputTokens: number;
    at: Date;
    /** A fork Run's call: counted on the org's fork day counter as well (RuntimeLlmSpendSnapshot.forkToday). */
    fork?: boolean;
}

/** What the store sums when it reserves: the three budget scopes of the call. */
export interface RuntimeLlmSpendSnapshot {
    run: number;
    pullRequest: number;
    orgToday: number;
    /** Only for a fork Run's call (usage.fork): what the org's fork Runs spent today. */
    forkToday?: number;
}

/**
 * The gateway's budget (S-47), in the product Postgres. Each call's consumption is
 * also its usage span in `observability_telemetry`; this store holds only the
 * counters the budget decides on and the reservations in flight.
 */
export interface RuntimeLlmUsageStore {
    /**
     * Check and reserve in one step (S-47): under a lock per org, sums the spend
     * (reservations in flight included), asks `decide` how much this call may
     * reserve, and inserts that reservation. Concurrent calls of one org see
     * each other's reservations, so they cannot all pass on the same total.
     * `decide` returns the tokens to reserve, or null to refuse.
     */
    reserve(input: {
        usage: Omit<RuntimeLlmUsageRecord, 'inputTokens' | 'outputTokens'>;
        orgDayStart: Date;
        decide: (spend: RuntimeLlmSpendSnapshot) => number | null;
    }): Promise<{ reservationId: string; tokens: number } | null>;
    /** Replaces a reservation with what the provider reported (the Run's cost reads the usage spans, not this). */
    settle(reservationId: string, actual: RuntimeLlmSettledUsage): Promise<void>;
    /** Drops a reservation whose call never happened or failed. */
    cancel(reservationId: string): Promise<void>;
    totalForRun(runId: string): Promise<number>;
}

/** What one settled call spent. Cache tokens are part of inputTokens. */
export interface RuntimeLlmSettledUsage {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    model?: string;
    /**
     * A call that failed after it may have spent (a timeout, a broken
     * stream, an unparsable answer): counted on the Run and the org's day,
     * never on the pull request's lifetime counter, so a provider outage
     * never locks a pull request out for good (v-product V-05).
     */
    failedAttempt?: true;
}

/**
 * The Runtime's LLM spend from the usage spans LLM.run writes (the source
 * Token Usage reads), priced per call at its tier with the org's overrides
 * (domain/llm-spend.ts). The budget counters are never read for cost.
 */
export interface RuntimeLlmSpendReader {
    /**
     * The org's Runtime spans in [start, end), only of `runIds` when given.
     * Undefined when this deployment cannot read them (no telemetry store or
     * price list here): the LLM part is then "not measured", never zero.
     */
    spendOf(query: { organizationId: string; start: Date; end: Date; runIds?: string[] }): Promise<RuntimeLlmSpendRow[] | undefined>;
}
export const RUNTIME_LLM_SPEND_READER = Symbol.for('RuntimeApi.LlmSpendReader');

/** Repositories configured for a team (to bound a team key's repo list). */
export interface RuntimeTeamRepositories {
    listRepositoryIds(input: OrgTeam): Promise<string[]>;
}

export const RUNTIME_WHO_CAN_ASK = ['maintainers', 'writers', 'anyone_in_org'] as const;
export type RuntimeWhoCanAsk = (typeof RUNTIME_WHO_CAN_ASK)[number];

export interface RuntimeRepositorySettingsRecord {
    repositoryId: string;
    /** The repo takes part in the Runtime (mode is not `off`); joining creates its environment. */
    pilot: boolean;
    whoCanAsk: RuntimeWhoCanAsk;
    /** When it runs (screen 2). Absent on rows written before the mode existed. */
    mode?: RuntimeMode;
    rules?: TriggerRule[];
    runOnAgentPullRequests?: boolean;
    runOnNewPushes?: boolean;
}

/** 👍/👎 on one tested path of a Run, one per user (screen 8). */
export type FindingFeedbackValue = 'up' | 'down';

export interface FindingFeedbackRecord {
    organizationId: string;
    runId: string;
    probeId: string;
    userId: string;
    value: FindingFeedbackValue;
    updatedAt: string;
}

/** `runtime_finding_feedback`, product Postgres, written by the API. */
export interface FindingFeedbackStore {
    listForRun(organizationId: string, runId: string): Promise<FindingFeedbackRecord[]>;
    /** `null` clears the user's vote. */
    set(input: Omit<FindingFeedbackRecord, 'value' | 'updatedAt'> & { value: FindingFeedbackValue | null }): Promise<void>;
}

export const RUNTIME_FINDING_FEEDBACK_STORE = Symbol.for('RuntimeApi.FindingFeedbackStore');

/**
 * A developer's "this change is intended" on a finding of a Run: one per
 * finding, with who marked it and when. A learning signal kept in the
 * product; it never changes the Run, its check or the comment, which say
 * what Kody measured.
 */
export interface FindingIntentRecord {
    organizationId: string;
    runId: string;
    probeId: string;
    userId: string;
    markedAt: string;
}

/** `runtime_finding_intent`, product Postgres, written by the API. */
export interface FindingIntentStore {
    listForRun(organizationId: string, runId: string): Promise<FindingIntentRecord[]>;
    /** Marks the finding (the latest marker wins); `intended: false` clears the mark. */
    set(input: Omit<FindingIntentRecord, 'markedAt'> & { intended: boolean }): Promise<void>;
}

export const RUNTIME_FINDING_INTENT_STORE = Symbol.for('RuntimeApi.FindingIntentStore');

/**
 * A kept check (docs/runtime/kept-checks.md): the probe of a regression a user
 * kept, so every later Run of the repository in that environment plays it again.
 */
export interface KeptCheckRecord {
    keptCheckId: string;
    organizationId: string;
    environmentId: string;
    repositoryId: string;
    /** The probe's shape (gate/stability.ts probeKeyOf): one active check per key. */
    probeKey: string;
    entryPoint: string;
    probe: KeptCheckProbe;
    assertions?: ProbeAssertions;
    differingFields: string[];
    sourceRunId: string;
    sourceProbeId: string;
    sourcePrNumber: number;
    keptBy: string;
    keptAt: string;
}

/** `runtime_kept_checks`, product Postgres, written by the API. Every read and write is org-scoped; removed checks are never read back. */
export interface KeptCheckStore {
    /** The active checks of an environment (and one of its repositories), oldest first, at most `limit`. */
    listActive(organizationId: string, scope: { environmentId: string; repositoryId?: string }, limit: number): Promise<KeptCheckRecord[]>;
    /** The org's active check, or null (another org's, or a removed one, reads as absent). */
    get(organizationId: string, keptCheckId: string): Promise<KeptCheckRecord | null>;
    /**
     * Keeps the check unless the scope already holds an active one of the same probe key
     * (answers it, `created: false`) or `max` active ones (answers `full`).
     */
    keep(input: Omit<KeptCheckRecord, 'keptCheckId' | 'keptAt'>, max: number): Promise<{ record: KeptCheckRecord; created: boolean } | { full: true }>;
    /** Marks the org's active check removed (who, when); false when there was none. */
    remove(organizationId: string, keptCheckId: string, removedBy: string): Promise<boolean>;
}

export const RUNTIME_KEPT_CHECK_STORE = Symbol.for('RuntimeApi.KeptCheckStore');

/** A pull request of one org: every read and write of the author description store names the org. */
export interface PullRequestKey {
    organizationId: string;
    repositoryId: string;
    prNumber: number;
}

/**
 * The last description a pull request's author wrote (docs/runtime/intent-oracle.md "When the review replaced the
 * description"): kept from the PR's events so a Run still reads it after the code review replaced the body with
 * Kody's summary. Another org's row reads as absent and is never written.
 */
export interface PullRequestAuthorDescriptionStore {
    remember(key: PullRequestKey, description: string): Promise<void>;
    lastAuthored(key: PullRequestKey): Promise<string | null>;
}
export const RUNTIME_PR_AUTHOR_DESCRIPTION_STORE = Symbol.for('RuntimeApi.PullRequestAuthorDescriptionStore');

/** The last outcome of one kept check and how many later PRs it failed on (runtime_kept_check_results). */
export interface KeptCheckResultSummary {
    keptCheckId: string;
    last?: { outcome: KeptCheckOutcomeKind; staleReason?: KeptCheckStaleReason; runId: string; prNumber: number; at: string };
    /** Distinct PRs other than the one it was kept from where it failed. */
    failuresOnLaterPrs: number;
}

/** runtime.runtime_kept_check_results through the read-only role; throws (503) when the Runtime database cannot be read. */
export interface KeptCheckResultsReader {
    summaries(organizationId: string, keptCheckIds: string[]): Promise<KeptCheckResultSummary[]>;
    /** The metric (docs/runtime/kept-checks.md §10): distinct (kept check, PR) pairs that failed on a PR other than the source, removed checks included. */
    failuresOnLaterPrs(organizationId: string, scope: { environmentId: string; repositoryId?: string }): Promise<number>;
}

/** The learned login's state per role of an environment (runtime_login_scripts, written by the worker; read only). */
export interface LoginScriptsReader {
    /**
     * Per role. `checkedAt`: the last time the row said something about the account (its state changed, or a session opened
     * with it); a state older than the account's last save is not about the account as it is now.
     */
    states(
        organizationId: string,
        environmentId: string,
    ): Promise<Record<string, { state: 'learned' | 'failed'; at?: string; code?: string; step?: number; checkedAt: string }>>;
}
export const RUNTIME_LOGIN_SCRIPTS_READER = Symbol.for('RuntimeApi.LoginScriptsReader');

export const RUNTIME_KEPT_CHECK_RESULTS_READER = Symbol.for('RuntimeApi.KeptCheckResultsReader');

/** `runtime_settings` and `runtime_repository_settings`, product Postgres (§8), written by the API. */
/** An automatic Proof repository, or an explicitly enabled CI suite with on-request Proofs. */
export interface AutomaticRepositoryRow {
    /** Present only for a suite-only row. No Proof or member repository is triggered by it. */
    suiteOnlyEnvironmentId?: string;
    organizationId: string;
    repositoryId: string;
    /** ISO time of the settings row's last write: the mode may have been turned on then. */
    updatedAt: string;
}

export type AutomaticRepositoryCursor = Partial<Record<'rules' | 'suites', Pick<AutomaticRepositoryRow, 'organizationId' | 'repositoryId'>>>;

/** Repositories with automatic work, across organizations: only the lost-webhook reconciler (a system job) reads it. */
export interface AutomaticRepositoriesReader {
    listAutomaticAcrossOrganizations(limit: number, after?: AutomaticRepositoryCursor): Promise<AutomaticRepositoryRow[]>;
}

/** The org row of `runtime_settings`; null when the org saved nothing. */
export interface RuntimeOrgSettingsRecord {
    tokenBudgetPerDay: number | null;
    /** 0..100, the share of measured changed lines a green Run must run (exercised-lines.md §7); null or absent: the deployment's. */
    exercisedLinesThresholdPercent?: number | null;
    /** US$ one hour of the org's own host costs, above 0 (run-cost.ts `MAX_USD_PER_HOST_HOUR` at most); null or absent: its hosts are not priced. */
    machineUsdPerHostHour?: number | null;
    /** What a partly tested Run with something left to decide concludes (contracts/enums.ts PARTLY_TESTED_CHECKS); null or absent: the default, action_required. */
    partlyTestedCheck?: PartlyTestedCheck | null;
}

export interface RuntimeSettingsStore {
    getOrganization(organizationId: string): Promise<RuntimeOrgSettingsRecord | null>;
    /** Only the token budget: the other columns of an existing row are kept. */
    setTokenBudget(organizationId: string, tokenBudgetPerDay: number | null): Promise<void>;
    /** Only the exercised-lines threshold: the other columns of an existing row are kept. */
    setExercisedLinesThreshold(organizationId: string, percent: number | null): Promise<void>;
    /** Only the price per host-hour: the other columns of an existing row are kept. */
    setMachineUsdPerHostHour(organizationId: string, usdPerHour: number | null): Promise<void>;
    /** Only the partly tested check: the other columns of an existing row are kept. */
    setPartlyTestedCheck(organizationId: string, check: PartlyTestedCheck | null): Promise<void>;
    listRepositories(organizationId: string): Promise<RuntimeRepositorySettingsRecord[]>;
    upsertRepository(organizationId: string, settings: RuntimeRepositorySettingsRecord): Promise<void>;
}

export type RuntimeReviewPolicyMode = 'off' | 'manual' | 'risk' | 'automatic';
export type RuntimeReviewRiskFallback = 'off' | 'manual';

export interface RuntimeReviewPolicyPreference {
    enabled?: boolean;
    mode?: RuntimeReviewPolicyMode;
    riskUnavailable?: RuntimeReviewRiskFallback;
    riskAssessmentActive?: boolean;
}

export type RuntimeReviewPreference =
    | boolean
    | RuntimeReviewPolicyPreference
    | undefined;

export interface RuntimeReviewSettingsReader {
    load(
        organizationId: string,
        teamIds: readonly string[],
    ): Promise<(teamId: string, repositoryId: string) => RuntimeReviewPreference>;
}

/** An environment row of the product Postgres (`runtime_environments`, §8). */
export interface ProductEnvironment {
    environmentId: string;
    /** Display name of the environment (defaults to the first repository's short name). */
    name?: string;
    organizationId: string;
    teamId: string;
    repositoryId: string;
    repositoryName: string;
    state: 'setup_requested' | 'active';
    setupRequestedAt?: string;
    /** The org admin keeps a failed default-branch setup's machines for diagnosis (§11 runbook). */
    diagnosticHold?: boolean;
    /** The org admin's warm pool size; null or absent: the plan's default. */
    poolSize?: number | null;
    /** The org admin's machine size for builds and services (contracts/machine-size.ts); null or absent: the cell's default. */
    machineSize?: MachineSizePreset | null;
    /** What a PR from a fork does (contracts/enums.ts); null or absent: require_approval. */
    forkPullRequests?: ForkPullRequestPolicy | null;
    /** When the machines are kept ready; null or absent: always (domain/pool.ts). */
    poolPolicy?: PoolPolicy | null;
    /** The last pull request event of the repository, for the policy's warm-up. */
    poolActivityAt?: string | null;
    /** The size the cell was last asked for; null: never asked. */
    poolAppliedSize?: number | null;
    /** This month's estimated machine-minutes kept ready. */
    poolUsage?: PoolUsage | null;
    /** The org's secrets in this environment's previews; absent: none (decision 4). */
    previewSecrets?: PreviewSecrets;
    /** Run the e2e suite on selected PR events as a CI check (docs/runtime/e2e-suites.md section 11); null or absent: the deployment's default (`API_RUNTIME_SUITE_CI`). */
    suiteCi?: boolean | null;
    suiteCiEvents?: SuiteCiEvent[] | null;
    suiteCiPolicy?: SuiteCiPolicy | null;
    /**
     * The recipe and build files saved through the environment editor or CLI. The product setup requester
     * uses this bundle until it is changed or removed.
     */
    submittedRecipe?: SubmittedRecipe | null;
    /**
     * Which PRs of its repository need this environment (environment-scope.ts): a repository can be the primary of
     * several environments (a monorepo's apps, one product in two shapes). Null or absent: every PR, as before.
     */
    scope?: EnvironmentScope | null;
    createdAt: string;
    updatedAt: string;
}

export interface GitRecipeSource {
    /** Legacy records may omit the connection. New selections always pin the provider and server. */
    integrationId?: string;
    repositoryId: string;
    repositoryName: string;
    /** Omit to follow the repository's current default branch. */
    branch?: string;
    path: string;
    /** Absent keeps the auxiliary files managed by Kodus. */
    buildFiles?: string[];
}

/** A recipe sent by a developer's agent: its text, its .kodus/ build files, which key sent it and when. */
export interface SubmittedRecipe {
    gitSource?: GitRecipeSource;
    /** Opt in to YAML from the primary default branch at setup time. Files stay managed. */
    followDefaultBranch?: boolean;
    content: string;
    files?: AuthoredFile[];
    keyId: string;
    submittedAt: string;
}

/** What the org admin sets on one environment (PATCH /runtime/environments/:id/settings). */
export type ProductEnvironmentSettings = Partial<{
    name: string;
    diagnosticHold: boolean;
    machineSize: MachineSizePreset | null;
    forkPullRequests: ForkPullRequestPolicy;
    poolSize: number | null;
    poolPolicy: PoolPolicy | null;
    previewSecrets: PreviewSecrets;
    suiteCi: boolean | null;
    suiteCiEvents: SuiteCiEvent[] | null;
    suiteCiPolicy: SuiteCiPolicy | null;
    scope: EnvironmentScope | null;
}>;

/** Every read and write names the org: another org's environment reads as absent and is never written. */
export interface ProductEnvironmentStore {
    /** Environments that read a configuration repository, regardless of workspace membership. */
    listByRecipeRepository?(organizationId: string, repositoryId: string): Promise<ProductEnvironment[]>;
    listByOrganization(organizationId: string): Promise<ProductEnvironment[]>;
    get(organizationId: string, environmentId: string): Promise<ProductEnvironment | null>;
    findByRepository(organizationId: string, repositoryId: string): Promise<ProductEnvironment | null>;
    /** get() of several environments of one org, in one read; ids it does not hold are left out. */
    getMany?(organizationId: string, environmentIds: readonly string[]): Promise<ProductEnvironment[]>;
    /** findByRepository() of several repositories of one org, in one read: at most one environment per repository. */
    findByRepositories?(organizationId: string, repositoryIds: readonly string[]): Promise<ProductEnvironment[]>;
    /** Every environment the repository is the primary of, the oldest first (the one findByRepository answers). */
    listByRepository?(organizationId: string, repositoryId: string): Promise<ProductEnvironment[]>;
    /**
     * A new environment row. The repository's first environment is made through ensureEnvironment (idempotent on the
     * repository); another one of the same repository (`additional`) always makes a row.
     */
    create(input: Omit<ProductEnvironment, 'environmentId' | 'createdAt' | 'updatedAt' | 'state' | 'setupRequestedAt'>): Promise<ProductEnvironment>;
    markSetupRequested(organizationId: string, environmentId: string, at: Date): Promise<void>;
    /** Keeps the recipe a developer's agent sent (env_recipe_submit); the next setup reads it. */
    setSubmittedRecipe(organizationId: string, environmentId: string, recipe: SubmittedRecipe): Promise<void>;
    /** The org admin's settings, written together in one update: a field left out keeps its value. */
    updateSettings(organizationId: string, environmentId: string, settings: ProductEnvironmentSettings): Promise<void>;
    markPoolActivity(organizationId: string, environmentId: string, at: Date): Promise<void>;
    /** What the cell was asked for and the month's usage, written together by the pool controller. */
    setPoolApplied(organizationId: string, environmentId: string, size: number, usage: PoolUsage): Promise<void>;
    /**
     * Every environment with a pool policy or a size asked of its cell, across organizations: only the
     * pool scheduler (a system job) reads it, and each row it acts on names its own org.
     */
    listPoolManagedAcrossOrganizations(limit: number): Promise<ProductEnvironment[]>;
}

/**
 * A repository of an environment (`runtime_environment_repositories`,
 * product Postgres): the `primary`, which is the environment's own
 * repository and holds the recipe, or a `member` booted beside it.
 */
export interface EnvironmentRepository {
    environmentId: string;
    organizationId: string;
    repositoryId: string;
    repositoryName: string;
    fullName: string;
    role: EnvironmentRepositoryRole;
    /** Its directory in the workspace (contracts/workspace.ts REPOSITORY_ALIAS_PATTERN), unique in the environment. */
    alias: string;
    /** A pull request of this repository starts a Run of this environment. */
    triggers: boolean;
    /** A Run boots this repository's open pull request of the same branch name instead of its default branch. */
    pairBranches: boolean;
    createdAt: string;
    updatedAt: string;
}

/** What may change on a repository of an environment; its role never does. */
export type EnvironmentRepositoryPatch = Partial<Pick<EnvironmentRepository, 'alias' | 'triggers' | 'pairBranches'>>;

/** The write would give the environment a second primary, an alias another of its repositories has, or more repositories than it may hold. */
export class EnvironmentRepositoryConflictError extends Error {
    constructor(readonly conflict: 'primary' | 'alias' | 'limit') {
        super(
            conflict === 'primary'
                ? 'The environment already has a primary repository'
                : conflict === 'alias'
                  ? 'Another repository of the environment has that alias'
                  : `An environment holds at most ${MAX_WORKSPACE_REPOSITORIES} repositories`,
        );
        this.name = 'EnvironmentRepositoryConflictError';
    }
}

/**
 * `runtime_environment_repositories`, written by the API. Every read and
 * write names the org: another org's environment has no repositories and is
 * never written.
 */
export interface EnvironmentRepositoryStore {
    /** The environment's repositories, the primary first, then by alias. */
    listByEnvironment(organizationId: string, environmentId: string): Promise<EnvironmentRepository[]>;
    /** Every environment the repository is part of, as its primary or a member. */
    listByRepository(organizationId: string, repositoryId: string): Promise<EnvironmentRepository[]>;
    /** listByEnvironment() of several environments of one org, in one read, in the same order per environment. */
    listByEnvironments?(organizationId: string, environmentIds: readonly string[]): Promise<EnvironmentRepository[]>;
    /** listByRepository() of several repositories of one org, in one read, oldest first. */
    listByRepositories?(organizationId: string, repositoryIds: readonly string[]): Promise<EnvironmentRepository[]>;
    /**
     * Adds the repository to the org's environment. Idempotent on (environment,
     * repository): an existing row is returned unchanged. Null when the
     * environment is not the org's. A second primary, an alias taken, or a
     * member past MAX_WORKSPACE_REPOSITORIES (the primary counted, even before
     * its row) throws EnvironmentRepositoryConflictError; adds that arrive
     * together never get past the cap.
     */
    add(input: Omit<EnvironmentRepository, 'createdAt' | 'updatedAt'>): Promise<EnvironmentRepository | null>;
    /** Removes a member; false when there is none, and for the primary, which leaves only with its environment. */
    remove(organizationId: string, environmentId: string, repositoryId: string): Promise<boolean>;
    /** Changes the given fields together; null when there is no such row. An alias taken throws EnvironmentRepositoryConflictError. */
    update(organizationId: string, environmentId: string, repositoryId: string, patch: EnvironmentRepositoryPatch): Promise<EnvironmentRepository | null>;
}

export const RUNTIME_MERGE_UNAVAILABLE_CHECK = Symbol.for('RuntimeApi.MergeUnavailableCheck');

export interface RuntimeMergeUnavailableCheck {
    publish(env: ProductEnvironment, headSha: string): Promise<void>;
}

/** Repositories connected to the org (integration config of its team). */
export interface RuntimeOrgRepositories {
    list(organizationId: string): Promise<{ teamId: string; repositories: Array<{ repositoryId: string; repositoryName: string; integrationId?: string; github?: boolean }> }>;
}

export interface EgressBlockedRow {
    host: string;
    port?: number;
    phase?: 'build' | 'test';
    count: number;
    lastAt?: string;
}

/** Read-only view of runtime_egress_events / runtime_egress_approvals (Runtime Postgres). */
/** Reads runtime_environment_setups (written by the runtime-worker only). */
/** Where a setup is, without its record: what a screen polls while a setup runs. */
export interface EnvironmentSetupStatus {
    environmentId: string;
    state: EnvironmentSetupRecord['state'];
    requestedAt: string;
    updatedAt: string;
    /** The latest request whose setup ended without a record of its own (the record's yieldedRequestedAt). */
    yieldedRequestedAt?: string;
    /** The live progress' own time (the worker saves it without touching updatedAt); only while setting up. */
    progressAt?: string;
}

export interface RuntimeEnvironmentSetupReader {
    /** The latest setup of that org's environment, or null. */
    get(organizationId: string, environmentId: string): Promise<EnvironmentSetupRecord | null>;
    /**
     * A template build's setup of that org's environment, by its command key (`template:<org>/<env>:<hostId>`), or
     * null. Its record lives in runtime_template_setups, never as the environment's latest: a template build does not
     * change the environment's own setup.
     */
    template?(organizationId: string, environmentId: string, setupKey: string): Promise<EnvironmentSetupRecord | null>;
    /** The status of the setup of each of these environments of one org, in one read; none for an environment never set up. */
    statuses?(organizationId: string, environmentIds: readonly string[]): Promise<EnvironmentSetupStatus[]>;
}

export const RUNTIME_ENVIRONMENT_SETUP_READER = Symbol.for('RuntimeApi.EnvironmentSetupReader');

/** An environment template build whose setup the fleet asked for and nobody has requested yet. */
export interface PendingTemplateSetup {
    organizationId: string;
    environmentId: string;
    /** The command key the fleet chose; the setup record that holds it means the setup was requested. */
    key: string;
}

/**
 * Reads runtime_env_templates (written by runtime-fleet): the `building` rows with a setup key asked for in the last
 * hour and no setup record for that key. Only the product holds the credentials a setup command carries.
 */
export interface RuntimeTemplateSetupReader {
    pending(limit: number): Promise<PendingTemplateSetup[]>;
}

export const RUNTIME_TEMPLATE_SETUP_READER = Symbol.for('RuntimeApi.TemplateSetupReader');

/** A baseline suite run the fleet asked for when an environment's template turned ready, and nobody has issued yet. */
export interface PendingSuiteBaseline {
    organizationId: string;
    environmentId: string;
    repositoryId: string;
    /** The default-branch commit the template was built from. */
    mainSha: string;
    /** The id the suite run will have: the command's `suiteRunId` and key, so a redelivery finds one run. */
    suiteRunId: string;
}

/**
 * Reads runtime_suite_baseline_requests (written by runtime-fleet): the queued requests whose suite run does not exist yet.
 * Read-only: the worker moves a request out of the queue when it starts the run. Only the product holds the credentials the
 * command carries.
 */
export interface RuntimeSuiteBaselineReader {
    pending(limit: number): Promise<PendingSuiteBaseline[]>;
}

export const RUNTIME_SUITE_BASELINE_READER = Symbol.for('RuntimeApi.SuiteBaselineReader');

/** The shadow of a selected PR run (docs/runtime/e2e-suites.md section 6.1 Proof b, D14) the Runtime recorded, and nobody has issued yet. */
export interface PendingSuiteShadow {
    organizationId: string;
    environmentId: string;
    repositoryId: string;
    /** The id the shadow's suite run will have: the command's `suiteRunId` and key. */
    shadowRunId: string;
    mergeSha?: string;
    prNumber: number;
    prSha: string;
    mergeBase: string;
    mainSha: string;
    /** What the PR changed and removed: the full run lists the PR's own spec files, not main's alone. */
    changedFiles: string[];
    removedFiles: string[];
}

/** Reads runtime_suite_shadows (written by the worker): the queued ones whose suite run does not exist yet. Read-only; the worker moves one out of the queue when it starts it. */
export interface RuntimeSuiteShadowReader {
    pending(limit: number): Promise<PendingSuiteShadow[]>;
}

export const RUNTIME_SUITE_SHADOW_READER = Symbol.for('RuntimeApi.SuiteShadowReader');

/**
 * Reads runtime_build_state_evictions (written by the hub from each cell's
 * heartbeat): the cells whose disk floor removed the environment's build
 * state and that still say so, with the free space and floor when the cell said them. Ids, times and sizes only.
 */
export interface RuntimeBuildStateEvictionReader {
    evictions(organizationId: string, environmentId: string): Promise<Array<{ cellId: string; evictedAt: string; freeBytes?: number; floorBytes?: number }>>;
}

export const RUNTIME_BUILD_STATE_EVICTION_READER = Symbol.for('RuntimeApi.BuildStateEvictionReader');

/**
 * The environment's newest ready template, as runtime-fleet records it (runtime_env_templates): the main commit it was built
 * at, when it turned ready, and how many main commits the fleet has seen since. Ids, hashes and times only. Null when none.
 */
export interface RuntimeTemplateReader {
    readyFor(organizationId: string, environmentId: string): Promise<{ mainSha?: string; builtAt: string; commitsBehind: number } | null>;
    /** The environment's template the Runtime stopped rebuilding after repeated failures (`retries_stopped`): how many failures, the last failure's reason and when. Null when none. */
    stoppedFor(organizationId: string, environmentId: string): Promise<{ failures: number; reason: string; stoppedAt: string } | null>;
    /** The environment's newest failed template build while it has no ready template: Runs boot from the cell base. Null when none. Optional: a reader without it says nothing. */
    failedFor?(organizationId: string, environmentId: string): Promise<{ reason: string; failedAt: string } | null>;
}

export const RUNTIME_TEMPLATE_READER = Symbol.for('RuntimeApi.TemplateReader');

/**
 * The agent runner of an org's Runtime work (ADR-057): the harness on the
 * org's LLM_TASK.runtime BYOK slot, resolved like the gateway resolves it. The
 * key stays in the slot until LLM.run builds the model; it never leaves the API.
 */
/**
 * What the usage span of each model call of a Runtime agent carries, so the
 * Run cost and the usage report attribute it (docs/runtime/usage-report.md):
 * the Run (or the setup's scope) it served and where.
 */
export interface RuntimeSpanAttribution {
    /** The Run's id, or the setup's learn scope (setupLearnScopeId) for the recipe author. */
    runId: string;
    task: string;
    repositoryId?: string;
    environmentId?: string;
    prNumber?: number;
}

export interface RuntimeAgentRunnerFactory {
    /** Null when the org has no LLM for the Runtime (no slot and no managed default). */
    forOrganization(orgTeam: OrgTeam, attribution?: RuntimeSpanAttribution): Promise<{ runner: AgentRunner; model?: string } | null>;
}

export const RUNTIME_AGENT_RUNNER_FACTORY = Symbol.for('RuntimeApi.AgentRunnerFactory');

/**
 * Who pays for an org's Runtime model calls, read before a budget is decided:
 * the org (an LLM_TASK.runtime BYOK slot) or Kodus (the managed model). A
 * lookup that fails answers kodus, so the managed maximum holds.
 */
export interface RuntimeLlmPayerResolver {
    paidBy(organizationId: string): Promise<LlmPaidBy>;
}

export const RUNTIME_LLM_PAYER = Symbol.for('RuntimeApi.LlmPayer');

/** runtime_lessons (ADR-018), written by the runtime-worker; the API only reads them. */
export interface RuntimeLessonReader {
    /** The org's active lessons; never another org's. */
    listByOrganization(organizationId: string): Promise<Lesson[]>;
}

export const RUNTIME_LESSON_READER = Symbol.for('RuntimeApi.LessonReader');

/** The provider is wired but cannot serve this org (no slot, no managed key): the gateway answers 503. */
export class LlmProviderUnavailableError extends Error {}

/** The org's calls kept moving the budget under this one: not reserved, try again (S-47). */
export class LlmBudgetBusyError extends Error {
    constructor() {
        super('The LLM budget of this organization is busy; try again');
    }
}

/** Kodus on-call users (API_RUNTIME_ONCALL_USER_IDS): global stop and managed cells. */
export const isKodusOncall = (config: Pick<RuntimeApiConfig, 'oncallUserIds'>, user: { uuid?: string } | undefined) =>
    !!user?.uuid && config.oncallUserIds.includes(user.uuid);

/** The claim rounds of Runs as the hub recorded them (runtime_claims), read only: what prices a Run's machine time. */
export interface RuntimeClaimUsageReader {
    /** By runId; a Run with no claim row is absent. Only rows of `organizationId`. */
    claimsOfRuns(organizationId: string, runIds: string[]): Promise<Map<string, RunClaimUsage[]>>;
}

/** The org's machine minutes of the current UTC day (runtime_machine_usage), read only; undefined without the read URL. */
/**
 * The Runtime Postgres rows the usage report reads (runtime_runs,
 * runtime_claims, runtime_environment_setups), with the read-only role inside
 * BEGIN READ ONLY (ADR-025); org-scoped, the filters in the query, bounded.
 */
export interface RuntimeUsageReportReader {
    /** The org's Runs requested in [start, end), newest first, at most `limit`; and how many there are in all. */
    runsOfMonth(organizationId: string, window: { start: Date; end: Date }, filters: UsageReportFilters, limit: number): Promise<{ runs: UsageRunRecord[]; total: number }>;
    /**
     * The claims of the Runs requested in the window (consumer runtime), and
     * every other claim created in it (setups, sandbox sessions, MCP, custom
     * agents), each at most `limit`; `truncated` when a limit cut one.
     */
    claimsOfMonth(organizationId: string, window: { start: Date; end: Date }, filters: UsageReportFilters, limit: number): Promise<{ claims: UsageClaimRecord[]; truncated: boolean }>;
    /** Only the org's preview claims created in the window, at most `limit`; `truncated` when the limit cut one. */
    previewClaimsOfMonth(organizationId: string, window: { start: Date; end: Date }, limit: number): Promise<{ claims: UsageClaimRecord[]; truncated: boolean }>;
    /** The org's sandbox operations audited in [start, end) (runtime_sandbox_audit). */
    sandboxOperationsOfMonth(organizationId: string, window: { start: Date; end: Date }): Promise<UsageSandboxOperations>;
}

export interface RuntimeMachineUsageReader {
    today(organizationId: string): Promise<RuntimeMachineUsageToday | undefined>;
}

/** One approval as the screens show it (docs/runtime/egress-allowlist.md §9). */
export interface EgressApprovalRow {
    host: string;
    approvedBy?: string;
    approvedAt?: string;
    /** inspected (GET/HEAD under pathPrefixes) or passthrough (full access; every approval before tiers). */
    mode?: 'inspected' | 'passthrough';
    pathPrefixes?: string[];
    source?: 'blocker' | 'settings';
    revokedAt?: string;
    revokedBy?: string;
    /** When a claim last got it (D5: approvals do not expire; this is their last use). */
    lastSentAt?: string;
}

/** One approval, revocation or settings change (runtime_egress_audit). */
export interface EgressAuditRow {
    action: 'approve' | 'revoke' | 'settings';
    environmentId?: string;
    host?: string;
    mode?: string;
    pathPrefixes?: string[];
    actor: string;
    source: string;
    sourceRef?: string;
    recommendedVersion?: number;
    reason?: string;
    at: string;
}

/** The org's outbound access settings (D2, D3); the defaults when never set. */
export interface EgressSettingsRow {
    recommendedEnabled: boolean;
    whoMayAdd: 'owners' | 'owners_and_repo_admins' | 'nobody';
    updatedBy?: string;
    updatedAt?: string;
}

export interface RuntimeEgressReader {
    blockedForRuns(organizationId: string, runIds: string[], since: Date): Promise<EgressBlockedRow[]>;
    /** The scope's approvals, revoked ones included (marked), newest first; ORG_EGRESS_SCOPE is the org list. */
    approvals(organizationId: string, environmentId: string): Promise<EgressApprovalRow[]>;
    /** The org's settings; never-set reads as the defaults (recommended on, owners only). */
    settings?(organizationId: string): Promise<EgressSettingsRow>;
    /** The audit, newest first, of one environment (or the org list) or of the whole org. */
    audit?(organizationId: string, environmentId?: string): Promise<EgressAuditRow[]>;
}

// The /mcp/env ports (Inc. 1) live beside their rules.
export * from './env-tools';

// External findings/task admission belongs to the product, never Runtime state.
export { RUNTIME_EXTERNAL_FINDINGS, RUNTIME_EXTERNAL_FINDINGS_STORE, RUNTIME_EXTERNAL_STOP_READER } from './external-findings';
export type { ExternalFindingsPort, ExternalFindingsStore, ExternalStopReader, ExternalTaskView } from './external-findings';

/**
 * Whether an organization may use the Runtime, a paid add-on: released to it (its
 * stored release track is `alpha` while the Runtime is in alpha,
 * `isKodyRuntimeReleasedToTrack`) and licensed to it (its license grants
 * `kody-runtime`), in cloud and self-hosted alike. The API binds the licensed gate
 * (`libs/ee/runtime/licensed-runtime-release.gate.ts`). Every entry point that
 * starts or shows Runtime work asks it, and a caller made without it opens
 * nothing; the paths that carry a Run already accepted (cell, hub, internal)
 * never do, so a Run in flight finishes.
 */
export const RUNTIME_RELEASE_GATE = Symbol.for('RuntimeApi.ReleaseGate');

export interface RuntimeReleaseGate {
    /** False on any doubt: no org, a check that failed, an unknown track. */
    isEnabledFor(organizationId: string | undefined): Promise<boolean>;
}

/**
 * The release check alone, without the license: whether the Runtime is released to the organization (its track,
 * while the Runtime is in alpha). Only the entitlement asks it, to tell the web that an org may see the Runtime
 * locked (released, not licensed) rather than not at all. Never opens Runtime work: entry points ask
 * `RUNTIME_RELEASE_GATE`. Bound to `ReleaseTrackRuntimeRelease` in `runtime-release-gate.module.ts`.
 */
export const RUNTIME_RELEASE_TRACK = Symbol.for('RuntimeApi.ReleaseTrack');
