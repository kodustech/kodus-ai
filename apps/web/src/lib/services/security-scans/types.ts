import type { AdvisoryChange } from "@libs/security-scan/domain/advisory-changes";
import type {
    PackageAlert,
    PackageReach,
} from "@libs/security-scan/domain/advisory-details";
import type { Ecosystem } from "@libs/security-scan/domain/lockfiles";
import type { RuntimeAlert } from "@libs/security-scan/domain/node-releases";
import type { PlanForecast } from "@libs/security-scan/domain/plan-forecast";
import type { ReportSince } from "@libs/security-scan/domain/report-changes";
import type { SecurityVulnerabilityClass } from "@services/issues/types";

export type Analysis = "code" | "supply" | "infrastructure" | "cloud";
export const analysisNames: Record<Analysis, string> = {
    code: "Code",
    supply: "Dependencies",
    infrastructure: "Infrastructure",
    cloud: "Cloud",
};
export const analysisLabel = (scan: { analyses?: Analysis[] }) =>
    scan.analyses?.map((a) => analysisNames[a]).join(" · ");
export type SecurityScanStatus =
    | "queued"
    | "running"
    | "completed"
    | "stopped_by_budget"
    | "failed"
    | "cancelled";

export type SecurityScanBudget = {
    maxUsd?: number;
    maxTokens?: number;
};

type ContractLocation = {
    repository: {
        id: string;
        platform: string;
        host: string;
        fullName: string;
        revision: string;
    };
    file: string;
    line: number;
};

/** Paths and byte counts of what a scan sent to the model: never file text. */
export type DataManifest = {
    provider: string;
    model: string;
    paths: Array<{
        path: string;
        repo?: string;
        bytes: number;
        reads: number;
        via: string[];
    }>;
    refused: Array<{ path: string; repo?: string; count: number }>;
    totals: {
        pathsSent: number;
        bytesSent: number;
        refusedCount: number;
        unattributedBytes: number;
        promptInputTokens: number;
    };
    truncated?: number;
    /** Bulk data kept out of search output: counts and names, never text. */
    leftOut?: { lines: number; paths: number; bytes: number; names?: string[] };
    later?: Array<{
        at: string;
        kind: "fix-check";
        path: string;
        bytes: number;
        model: string;
        refused?: true;
    }>;
};

export type SecurityScan = {
    uuid: string;
    organizationId: string;
    teamId: string;
    repository: {
        id: string;
        name: string;
        fullName: string;
        platform: string;
        host?: string;
        defaultBranch: string;
    };
    status: SecurityScanStatus;
    budget: SecurityScanBudget;
    spend: {
        usd: number;
        inputTokens: number;
        outputTokens: number;
        requests: number;
    };
    commitSha?: string;
    coverage?: {
        examinedFiles: string[];
        /** Per class, the files read to the end; absent on older scans. */
        examinedByClass?: {
            vulnerabilityClass: SecurityVulnerabilityClass;
            filePaths: string[];
        }[];
        /** Areas an earlier scan of the same commit read for this one. */
        inheritedExaminedByClass?: {
            vulnerabilityClass: SecurityVulnerabilityClass;
            filePaths: string[];
        }[];
        unitsTotal: number;
        unitsDone: number;
        unitsFailed: number;
        unitsSkippedByBudget: number;
        /** Files not read in full with a finished check; absent on older scans. */
        unitsPartly?: number;
        /** One check is one file for one type of vulnerability. */
        checksDone?: number;
        checksPlanned?: number;
        languages: string[];
        /** Languages whose pattern search failed: the plan may miss their files. */
        mapFailedLanguages?: string[];
        /** Candidate files past the plan's limit, never read by this scan. */
        filesBeyondPlan?: number;
        /** Incremental: files left out because nothing they read changed. */
        unchangedFiles?: number;
        /** Areas not read to the end, by name (capped) and in all. */
        notExamined?: {
            file: string;
            classes: SecurityVulnerabilityClass[];
            state: "failed" | "not_reached";
            /** Findings kept by a unit stopped at the limit. */
            findings?: number;
        }[];
        notExaminedTotal?: number;
        /** How far the scan read each class it planned. */
        byClass?: {
            vulnerabilityClass: SecurityVulnerabilityClass;
            state: "read" | "partly" | "not_read";
            read: number;
            total: number;
        }[];
        /** What the plan and the limit buy, made with the plan. */
        forecast?: PlanForecast;
    };
    outcome?: {
        created: number;
        stillOpen: number;
        reopened: number;
        dismissed: number;
        resolved: number;
        /** Findings the independent check refuted: never reported. */
        refuted?: number;
        /** Open issues folded into another with the same root cause. */
        consolidated?: number;
    };
    modelName?: string;
    /** The model picked for this scan; the Deep scan routing's when unset. */
    modelId?: string;
    includeLinkedRepositories?: boolean;
    /** What reached the model provider; absent on scans before it existed. */
    dataManifest?: DataManifest;
    instructionReview?:
        | {
              summary: string;
              limitations: string;
              policies?: {
                  index: number;
                  summary: string;
                  limitations: string;
                  evidence: { label: string; source: string }[];
              }[];
              sources?: string[];
              partial?: boolean;
          }
        | { skipped: "budget" | "unavailable" };
    businessPolicies?: string[];
    customInstructions?: string;
    contextProfile?: string;
    analyses?: Analysis[];
    /**
     * Each cloud account's outcome while the scan runs, so a failure shows
     * before the scan ends. Running scans only, and plugin managers only.
     */
    cloudProgress?: {
        connectionId: string;
        name: string;
        status: "read" | "partial" | "failed";
        cause?: import("./cloud-sign-in").AccountCause;
        stage?: "kodus" | "aws";
        error?: string;
        at: string;
    }[];
    applicationReport?: {
        monitoring?: AdvisoryMonitoring;
        review?: Partial<Record<Exclude<Analysis, "code">, string>>;
        /** The written summary was not produced; the rest of the scan ran. */
        reviewSkipped?: "unavailable";
        partial: boolean;
        catalog: boolean;
        /** Cloud accounts the scan read; shown only to plugin managers. */
        accounts?: {
            connectionId: string;
            name: string;
            status: "read" | "partial" | "failed";
            /** Why it was not read in full. Older scans lack it. */
            cause?: import("./cloud-sign-in").AccountCause;
            /** The error name of a refused sign-in. Older scans lack it. */
            error?: string;
            /** Whose side a refused sign-in broke on. Older scans lack it. */
            stage?: "kodus" | "aws";
            /** Which modules were read, not granted, failed or off. Older scans lack it. */
            modules?: Partial<
                Record<
                    import("./cloud").CloudModule,
                    "read" | "denied" | "failed" | "off"
                >
            >;
            /** The modules the connection asked for. Older scans lack it. */
            enabled?: import("./cloud").CloudModule[];
            /** What AWS's answer narrowed a refused sign-in down to. */
            detail?: import("./cloud-sign-in").SignInDetail;
            /** The issuer, role and region a refused sign-in was made with. */
            signedWith?: import("./cloud-sign-in").SignedWith;
            coverage?: {
                region?: string;
                buckets?: { total: number; read: number };
                threats?: {
                    source: "Security Hub" | "GuardDuty" | "none";
                    filter?: string;
                    capped?: true;
                    incomplete?: "error";
                };
                /** Regions, or parts, that did not answer; capped: more than the scan reads. */
                instances?: { notRead: string[]; capped?: true };
                activity?: { capped?: true };
                network?: { notRead: string[]; capped?: true };
                access?: {
                    notRead: ("roles" | "people" | "alarms")[];
                    capped?: true;
                };
            };
            total: number;
            /** Modules with a critical or high finding left out of `findings`. */
            severeLeftOut?: string[];
            /** Capped: one of every check before a second of any. `total` counts all. */
            findings?: {
                severity: "critical" | "high" | "medium" | "low";
                kind?: string;
                title: string;
                resource: string;
                /** One setting on many buckets: the names; `resource` says how many. */
                resources?: string[];
                package?: string;
            }[];
        }[];
        /** The review's ranking of the account findings; plugin managers only. */
        cloudPriorities?: {
            title: string;
            why: string;
            impact: string;
            fix: string;
            findings: {
                account: string;
                severity: "critical" | "high" | "medium" | "low";
                kind?: string;
                title: string;
                resource: string;
                resources?: string[];
                source: string;
                package?: string;
                code?: { file: string; line: number };
            }[];
        }[];
        /** What moved since the last completed scan of the repository. */
        since?: ReportSince;
        /** Possible attack chains nobody could confirm or rule out: titles. */
        uncheckedChains?: string[];
        /** Why nobody looked for attack chains; absent when it was done. */
        chainsSkipped?: "budget" | "failed";
        /** Attacks that combine code, cloud, credentials and agent files. */
        attackChains?: {
            title: string;
            story: string;
            impact: string;
            breakingFix: string;
            fixFile?: string;
            severity: "critical" | "high" | "medium" | "low";
            rationale: string;
            assumption?: string;
            evidence: {
                id: string;
                kind: "cloud" | "code" | "secret" | "agent" | "access";
                label: string;
                place?: string;
                account?: string;
            }[];
        }[];
        buckets: {
            provider?: string;
            environment?: string;
            kind?: string;
            name: string;
            observed: string;
            status: string;
        }[];
        sources: {
            repository: {
                fullName: string;
                revision: string;
                id?: string;
                host?: string;
                platform?: string;
            };
            partial: boolean;
            /** What set `partial`; absent on scans from before the split. */
            partialCauses?: {
                packages?: true;
                containers?: true;
                terraform?: true;
                other?: true;
            };
            /** Dockerfiles, compose files and manifests that did not parse. */
            containerUnread?: string[];
            /** What the package cap and the read budget left out; absent on older scans. */
            packagesCut?: {
                listed: number;
                notListed: number;
                directNotListed: number;
                invalid: number;
                lockfilesCut: string[];
            };
            /** Dependencies left out of advisory checks: private, own or unpinned. */
            uncheckedDeps?: number;
            uncheckedActions?: number;
            /** A Terraform file did not parse or the list was cut. */
            terraformIncomplete?: boolean;
            /** Terraform files read; absent on older scans. */
            terraformFiles?: number;
            /** Dockerfiles and compose files read; absent on older scans. */
            containerFiles?: number;
            /** Looked up on OSV during the scan: the team lets it. */
            advisoriesChecked?: boolean;
            /** Alerts were on, but OSV did not answer during the scan. */
            advisoriesFailed?: boolean;
            /** Lockfiles the read did not open; absent on older scans. */
            lockfilesNotRead?: string[];
            /** package.json, pyproject.toml and the like with no lockfile, so none of their packages is listed (up to 20). */
            manifestsWithoutLock?: string[];
            /** .github/dependabot.yml lists github-actions. */
            githubActionsUpdates?: true;
            packages: {
                name: string;
                version: string;
                path: string;
                parent: string;
                advisories: string[];
                /** Absent: npm. */
                ecosystem?: Ecosystem;
                dev?: true;
                /** Where the code uses it, for a package with advisories. */
                reach?: PackageReach;
            }[];
            resources: {
                kind: string;
                name: string;
                path: string;
                /** Dockerfile FROM and image: lines. */
                line?: number;
                versioning?: string;
            }[];
            /** What the repository lets its AI agents do. */
            agentRisks?: {
                rule: string;
                severity: "critical" | "high" | "medium" | "low";
                path: string;
                line?: number;
                name?: string;
                facts?: string[];
                /** Unpinned actions: every use, and what the workflow reaches. */
                uses?: {
                    action: string;
                    ref: string;
                    line: number;
                    job?: string;
                }[];
                reach?: { release?: true; idToken?: true; secrets?: true };
                idTokenJobs?: {
                    job: string;
                    needed: boolean;
                    tracedAll?: boolean;
                    untraced?: string[];
                }[];
                /** Static cloud key rows: the cloud, the key's name (never its value), the deploy jobs, a keyless workflow of the same repository. */
                provider?: "aws" | "gcp" | "azure";
                keyName?: string;
                jobs?: string[];
                keylessExample?: { path: string; line?: number };
            }[];
            /** The agents, skills and MCP servers the repository declares. */
            agents?: AgentEntry[];
            /** It declared more than the inventory keeps. */
            agentsMore?: true;
            /** What changed since the scan named in agentsSince. */
            agentChanges?: AgentChange[];
            agentsSince?: {
                scanId: string;
                at: string;
                incomplete?: true;
                /** Reports stored before one baseline per report only: the nearest scan that read the agents in full. */
                carried?: true;
                /** No scan within reach read the agents: nothing was compared. */
                unavailable?: true;
                /** That scan did not include Infrastructure. */
                notSelected?: true;
                scanner?: number;
            };
            /** The scanner version that read the agent files; absent is version 1. */
            agentsScanner?: number;
            /** Agent files found and not read, by class and cause. */
            agentUnread?: {
                class:
                    | "workflows"
                    | "skills"
                    | "mcp"
                    | "settings"
                    | "instructions"
                    | "catalogs";
                paths: string[];
                more?: number;
                reason: "count" | "bytes" | "size" | "failed" | "denied";
            }[];
            /** An agent file was not read or did not parse. */
            agentsIncomplete?: true;
            /** Agent files found and read, per kind. Absent on older scans. */
            agentCoverage?: Partial<
                Record<
                    | "workflows"
                    | "skills"
                    | "mcp"
                    | "settings"
                    | "instructions"
                    | "catalogs",
                    { found: number; read: number }
                >
            >;
            /** Credential files listed by name (never read); absent on older scans. */
            sensitiveFiles?: { path: string; kind: string }[];
            sensitiveFilesMore?: true;
            /** First CODEOWNERS owner of check places, by path. */
            ownerOf?: Record<string, string>;
            /** How the repository runs its containers. */
            containerRisks?: {
                rule: string;
                severity: "critical" | "high" | "medium" | "low";
                path: string;
                line?: number;
                name?: string;
                facts?: string[];
            }[];
            /** Protections of the sign-in, the database and stored chats not found. */
            safeguardRisks?: {
                rule: string;
                severity: "critical" | "high" | "medium" | "low";
                path: string;
                line?: number;
                name?: string;
                facts?: string[];
            }[];
            attemptLimit?: true;
            /** The search for them stopped early. */
            safeguardsUnread?: true;
            /** How the repository's Terraform sets up its cloud. */
            terraformRisks?: {
                rule: string;
                severity: "critical" | "high" | "medium" | "low";
                path: string;
                line?: number;
                name?: string;
                facts?: string[];
            }[];
            /** Credentials written in the repository, by kind only. */
            secretRisks?: {
                rule: string;
                severity: "critical" | "high" | "medium" | "low";
                path: string;
                line?: number;
                facts?: string[];
                /** The same row in other languages of the docs. */
                alsoIn?: string[];
                alsoInMore?: true;
                /** An AWS key ID's first and last four characters. */
                hint?: string;
                /** What a connected account said about that key (plugin managers only). */
                key?: {
                    connectionId: string;
                    environment: string;
                    state:
                        | "active"
                        | "inactive"
                        | "gone"
                        | "elsewhere"
                        | "unknown";
                    owner?: string;
                    lastUsed?: string;
                    service?: string;
                };
            }[];
            /** The checkout had more credential places than the scan keeps. */
            secretsMore?: true;
            /** The credential search stopped early: the list may be short. */
            secretsUnread?: true;
        }[];
    };
    contractReport?: {
        partial: boolean;
        repositoriesReviewed?: number;
        serviceLinks?: {
            kind: "OpenAPI" | "AsyncAPI" | "gRPC" | "dependsOn" | "consumesApi";
            from: Omit<ContractLocation, "line">;
            to: Omit<ContractLocation, "line">;
        }[];
    };
    mode?: SecurityScanMode;
    scheduleId?: string;
    error?: string;
    startedAt?: string;
    finishedAt?: string;
    /** Detail only: what the independent check set aside, and why. */
    refutedFindings?: {
        title: string;
        filePath: string;
        startLine: number;
        vulnerabilityClass: SecurityVulnerabilityClass;
        cwe?: string;
        rationale: string;
    }[];
    /** What the application report could not read; absent on older scans. */
    readGaps?: import("./read-gaps").ReadGap[];
    /** The scan has a report, even when the list leaves its content out. */
    hasReport?: true;
    createdAt: string;
    updatedAt: string;
};

/** incremental: only what changed since earlier scans; full: everything again. */
export type SecurityScanMode = "incremental" | "full";

export type StartSecurityScanPayload = {
    teamId: string;
    /**
     * Git provider repository id, the same as `issue.repository.id`. Left out,
     * a scan of Cloud alone reads the team's cloud accounts.
     */
    repositoryId?: string;
    mode?: SecurityScanMode;
    modelId?: string;
    includeLinkedRepositories?: boolean;
    businessPolicies?: string[];
    customInstructions?: string;
    contextProfile?: string;
    analyses?: Analysis[];
} & SecurityScanBudget;

export type ScanCadence = "daily" | "weekly";

export type SecurityScanSchedule = {
    uuid: string;
    teamId: string;
    repository: { platform: string; host: string; id: string };
    cadence: ScanCadence;
    budget: SecurityScanBudget;
    mode: SecurityScanMode;
    modelId?: string;
    includeLinkedRepositories?: boolean;
    businessPolicies?: string[];
    customInstructions?: string;
    contextProfile?: string;
    analyses?: Analysis[];
    enabled: boolean;
    nextRunAt: string;
    lastRunAt?: string;
    lastScanId?: string;
    lastError?: string;
};

export type SaveScanSchedulePayload = {
    teamId: string;
    /** Left out for a schedule of Cloud alone. */
    repositoryId?: string;
    cadence: ScanCadence;
    mode?: SecurityScanMode;
    modelId?: string;
    includeLinkedRepositories?: boolean;
    businessPolicies?: string[];
    customInstructions?: string;
    contextProfile?: string;
    analyses?: Analysis[];
    enabled?: boolean;
    /** It repeats a scan just started: the first run counts from it. */
    afterScan?: boolean;
} & SecurityScanBudget;

export const isSecurityScanActive = (scan: Pick<SecurityScan, "status">) =>
    scan.status === "queued" || scan.status === "running";

/** What the team chose for one repository; both off until someone turns them on. */
export type PackageCheck = {
    /** Scans send its package names to OSV.dev to find known vulnerabilities. */
    check: boolean;
    /** The check repeats between scans, and someone is told what is new. */
    alerts: boolean;
};

export type AdvisoryMonitoring = {
    fixes?: { number: number; url: string; sha: string; ids: string[] }[];
    /** The team lets the packages be looked up on OSV.dev. */
    enabled: boolean;
    /** They are also looked up every 15 minutes, and someone is told. */
    alerts?: boolean;
    checkedAt?: string;
    failed?: boolean;
    partial?: boolean;
    tracked?: number;
    otherScan?: boolean;
    /** Packages with advisories, most urgent first; see advisory-details.ts. */
    packages?: PackageAlert[];
    /** What changed in an advisory after it was listed, newest first. */
    changes?: AdvisoryChange[];
    /** CISA's list of attacked vulnerabilities was not read lately. */
    exploitedUnread?: boolean;
    /** Pinned Node versions behind a security release or past end of life. */
    runtimes?: RuntimeAlert[];
    /** The upgrade prompt for what needs action, built by the API. */
    prompt?: string;
};

export type AgentKind =
    | "instructions"
    | "skill"
    | "command"
    | "subagent"
    | "mcp"
    | "settings"
    | "workflow";

/** One declared agent piece: names, counts and digests only, never values. */
export type AgentEntry = {
    kind: AgentKind;
    path: string;
    name?: string;
    digest?: string;
    mcp?: {
        command?: string;
        package?: string;
        version?: string;
        url?: string;
        env?: string[];
        headers?: string[];
    };
    settings?: { hooks: string[]; allow: number; bypass?: true };
    /** What a skill or command may do without asking. */
    grants?: string[];
    workflow?: { jobs: string[] };
};

export type AgentChange = {
    change: "added" | "removed" | "changed" | "detected";
    kind: AgentKind;
    path: string;
    name?: string;
    details?: { field: string; before?: string; after?: string }[];
};
