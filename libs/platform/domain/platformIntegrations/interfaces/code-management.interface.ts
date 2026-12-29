import { Reaction } from '@libs/code-review/domain/codeReviewFeedback/enums/codeReviewCommentReaction.enum';
import type { OwnApprovalState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/own-approval-state';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import {
    FileChange,
    Repository,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { Commit } from '@libs/core/infrastructure/config/types/general/commit.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { WebhookSetupResult } from '../types/codeManagement/webhook-setup.type';
import type {
    RepositoryArchiveAnswer,
    RepositoryArchiveLinkAnswer,
    RepositoryArchiveRequest,
} from '../types/codeManagement/repository-archive.type';
import { TreeItem } from '@libs/core/infrastructure/config/types/general/tree.type';
import { IntegrationConfigEntity } from '@libs/integrations/domain/integrationConfigs/entities/integration-config.entity';

import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import {
    CheckEvidence,
    CheckEvidenceSupport,
    GetCheckEvidenceParams,
} from '../types/codeManagement/checkEvidence.type';
import { GitCloneParams } from '../types/codeManagement/gitCloneParams.type';
import {
    CodeManagementIssue,
    GetIssueParams,
    ListIssuesParams,
} from '../types/codeManagement/issues.type';
import { Organization } from '../types/codeManagement/organization.type';
import {
    PullRequest,
    PullRequestAuthor,
    PullRequestCodeReviewTime,
    PullRequestReviewComment,
    PullRequestReviewState,
    PullRequestsWithChangesRequested,
    PullRequestWithFiles,
} from '../types/codeManagement/pullRequests.type';
import { Repositories } from '../types/codeManagement/repositories.type';
import { RepositoryFile } from '../types/codeManagement/repositoryFile.type';
import { RepositoryAccessDiagnosis } from '../types/codeManagement/repositoryAccessDiagnosis.type';
import { ICommonPlatformIntegrationService } from './common.interface';
import type {
    ApprovalTeamMembership,
    ApprovalTeamMembershipParams,
} from '../types/codeManagement/approvalTeamMembership.type';

type GitActor = {
    name: string;
    email?: string;
};

export type PullRequestFileChange = {
    path: string;
    content?: string;
    operation?: 'upsert' | 'delete';
};

export type CodeManagementConnectionStatus = {
    hasConnection: boolean; // Whether there is a connection with the tool (e.g., GitHub)
    isSetupComplete: boolean; // Whether the tool is configured (e.g., repositories)
    config?: object;
    platformName: string;
    category?: IntegrationCategory;
};

/** An account as a host webhook names it. */
export interface HostAccount {
    login: string;
    node_id: string;
    /** GitHub: `Bot` for an App, `User` for a person. */
    type?: string;
}

/** Which pull request comment to read back from the provider. */
export interface ReadCommentParams {
    organizationAndTeamData: OrganizationAndTeamData;
    repository: { id: string; name?: string; owner?: string };
    commentId: string | number;
    /** A comment on a line of the diff, not on the conversation. */
    onDiff?: boolean;
    /** The PR the comment is on, where the provider reads comments per PR. */
    pullRequestNumber?: number;
    /** Azure Repos: a comment id is unique only within its thread. */
    threadId?: string | number;
}

/** A comment as the provider stores it. */
export interface StoredComment {
    login: string;
    /** The author's id, where the provider names users by one. */
    authorId?: string;
    body: string;
    pullRequestNumber?: number;
}

export interface ICodeManagementService extends ICommonPlatformIntegrationService {
    getApprovalTeamMembership?(
        params: ApprovalTeamMembershipParams,
    ): Promise<ApprovalTeamMembership>;
    /**
     * Read the host's native issue tracker. Optional: implemented per provider
     * as the generic issues MCP rolls out (GitHub first). The facade throws a
     * clear error for platforms that don't implement it yet.
     */
    listIssues?(params: ListIssuesParams): Promise<CodeManagementIssue[]>;
    getIssue?(params: GetIssueParams): Promise<CodeManagementIssue | null>;
    /**
     * Optional refinement of issue support beyond "the method exists" — e.g.
     * Bitbucket implements `listIssues` but Data Center/Server has no issue
     * tracker, so it returns false there.
     */
    supportsIssues?(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<boolean>;

    /**
     * Read the CI results the customer's own pipeline produced for a commit.
     * Optional: implemented per provider, and at two depths — every host can
     * report check names and pass/fail, only some expose per-line findings.
     * The facade degrades to no evidence rather than failing the review.
     */
    getCheckEvidence?(params: GetCheckEvidenceParams): Promise<CheckEvidence[]>;
    /**
     * Unified-diff hunks for specific paths, when the host's file listing
     * omitted them. GitHub drops `patch` once a file's diff passes a size
     * limit — which is exactly what a dependency bump does — and the raw diff
     * media type is the only surface that still carries the hunks. Optional:
     * a host without it simply keeps the gap, as it does today.
     */
    getFilePatches?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name: string; owner?: string };
        prNumber: number;
        paths: string[];
    }): Promise<Array<{ path: string; patch: string }>>;
    /**
     * What this host can actually report. Absent means status-only, which is
     * the conservative reading of "the reader exists but says nothing more".
     */
    supportsCheckEvidence?(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<CheckEvidenceSupport>;

    findRepositoryByName(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        name: string;
    }): Promise<Partial<Repository> | null>;
    createPullRequestWithFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        sourceBranch?: string;
        targetBranch?: string;
        baseBranch?: string;
        title?: string;
        description?: string;
        commitMessage?: string;
        author?: GitActor;
        files: PullRequestFileChange[];
    }): Promise<Partial<PullRequest> | null>;
    uploadFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        branchName?: string;
        baseBranch?: string;
        files: PullRequestFileChange[];
        message?: string;
        author?: GitActor;
    }): Promise<boolean>;

    getPullRequests(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository?: {
            id: string;
            name: string;
        };
        filters?: {
            startDate?: Date;
            endDate?: Date;
            state?: PullRequestState;
            author?: string;
            branch?: string;
        };
    }): Promise<PullRequest[]>;
    getPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        includeLabels?: boolean;
        // Azure agent routing only. Approval snapshots must stay label-independent.
        includeAgentLabels?: boolean;
        // Only the state is read: skips extra lookups (Bitbucket Cloud full
        // commit hashes) that would cost provider calls per PR.
        stateOnly?: boolean;
    }): Promise<PullRequest | null>;
    getRepositories(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        filters?: {
            archived?: boolean;
            organizationSelected?: string;
            visibility?: 'all' | 'public' | 'private';
            language?: string;
        };
        options?: {
            includePullRequestMetrics?: {
                lastNDays?: number;
                limit?: number;
            };
            // A screen is waiting: providers that back off on rate limits
            // give up sooner. Only Bitbucket Cloud reads it today.
            interactive?: boolean;
        };
    }): Promise<Repositories[]>;
    getListMembers(
        params: any,
    ): Promise<{ name: string; id: string | number }[]>;
    verifyConnection(params: any): Promise<CodeManagementConnectionStatus>;
    getPullRequestsWithFiles(params): Promise<PullRequestWithFiles[] | null>;
    getPullRequestsForRTTM(params): Promise<PullRequestCodeReviewTime[] | null>;
    getCommits(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository?: Partial<Repository>;
        filters?: {
            startDate?: Date;
            endDate?: Date;
            author?: string;
            branch?: string;
        };
    }): Promise<Commit[]>;
    getOrganizations(params: any): Promise<Organization[]>;

    getFilesByPullRequestId(params): Promise<any[] | null>;
    /**
     * The PR's files changed since `lastCommit`. `keepRemovedFiles` also
     * keeps the files deleted since then that the PR no longer lists (one it
     * added and later deleted), with status `removed`. Honored by GitHub,
     * GitLab and Bitbucket Data Center; Azure Repos, Bitbucket Cloud and
     * Forgejo ignore it and leave such a file out, so a grouped suggestion
     * with a location in it stays partial there.
     */
    getChangedFilesSinceLastCommit(params: any): Promise<any | null>;
    /**
     * The PR's diff as it stood when `headSha` was its head: from the merge
     * base of the base and `headSha` to `headSha`. The base is `baseSha`, the
     * base commit the PR was read against then, when known; else the tip of
     * `baseBranch` (or of the PR's target, on Bitbucket), which a rewritten
     * base branch has moved (#2872). Azure Repos reads the merge base its PR
     * iteration kept and ignores both. Null when the host can't give it whole
     * (commit gone, response capped, no such API).
     */
    getPullRequestFilesAtCommit(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; project?: { id: string } };
        prNumber: number;
        baseBranch: string;
        baseSha?: string;
        headSha: string;
    }): Promise<FileChange[] | null>;
    createReviewComment(params: any): Promise<any | null>;
    createCommentInPullRequest(params): Promise<any[] | null>;
    getRepositoryContentFile(params: any): Promise<any | null>;

    /**
     * Batch-fetch file contents in a single round-trip. Implementations
     * that support it (GitHub via GraphQL aliasing) return a Map keyed
     * by filename. Adapters without a batch capability return `null` —
     * callers fall back to per-file `getRepositoryContentFile`.
     */
    getRepositoryContentBatch(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: any };
        files: Array<{ filename: string; sha?: string }>;
        pullRequest?: any;
    }): Promise<Map<string, any> | null>;

    getPullRequestByNumber(params: any): Promise<any | null>;

    getCommitsForPullRequestForCodeReview(params: any): Promise<any[] | null>;
    createIssueComment(params: any): Promise<any | null>;
    createSingleIssueComment(params: any): Promise<any | null>;
    updateIssueComment(params: any): Promise<any | null>;
    minimizeComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        commentId: string;
        reason?:
            | 'ABUSE'
            | 'OFF_TOPIC'
            | 'OUTDATED'
            | 'RESOLVED'
            | 'DUPLICATE'
            | 'SPAM';
    }): Promise<any | null>;

    findTeamAndOrganizationIdByConfigKey(
        params: any,
    ): Promise<IntegrationConfigEntity | null>;
    getDefaultBranch(params: any): Promise<string>;
    getPullRequestReviewComment(params: any): Promise<any | null>;
    /**
     * Recent review + conversation comments for a whole repository, newest
     * first, grouped by pull request.
     *
     * OPTIONAL: only providers with a repository-level comment listing can
     * answer this in a bounded number of calls (GitHub can; GitLab, Bitbucket
     * and Azure DevOps expose comments per merge/pull request only). Callers
     * must fall back to the per-PR walk when it is absent -- see issue #1686.
     */
    getRecentRepositoryComments?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        filters?: { startDate?: string; endDate?: string };
        limit?: number;
    }): Promise<Array<{
        pr: { pull_number: number };
        generalComments: any[];
        reviewComments: any[];
        files: { filename: string }[];
    }> | null>;
    createResponseToComment(params: any): Promise<any | null>;
    updateDescriptionInPullRequest(params: any): Promise<any | null>;
    getAuthenticationOAuthToken(params: any): Promise<string>;
    countReactions(params: any): Promise<any[]>;
    getLanguageRepository(params: any): Promise<any | null>;
    getRepositoryAllFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: {
            id: string;
            name: string;
        };
        filters?: {
            branch?: string;
            filePatterns?: string[];
            excludePatterns?: string[];
            maxFiles?: number;
        };
        /**
         * Throw a `RepositoryListingError` instead of returning `[]` when the
         * repository cannot be listed, so a failure is not read as a
         * repository without the files.
         */
        throwOnError?: boolean;
    }): Promise<RepositoryFile[]>;
    getCloneParams(params: any): Promise<GitCloneParams>;
    mergePullRequest(params: any): Promise<any>;
    approvePullRequest(params: any): Promise<any>;
    /** Hands back the summary comment the host keeps open next to the request, where it leaves one. */
    requestChangesPullRequest(
        params: any,
    ): Promise<{ summaryCommentId?: string } | null | void>;

    getAllCommentsInPullRequest(params: any): Promise<any[]>;

    getUserByUsername(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        username: string;
    }): Promise<any>;

    /**
     * Batch-fetch user data by login in a single round-trip. Pre-warms
     * the cache used by `getUserByUsername`. Implementations that
     * support it (GitHub via GraphQL aliasing) return a Map keyed by
     * normalized login. Adapters without a batch capability return
     * `null` — callers fall back to per-user `getUserByUsername`.
     */
    getUsersByUsername(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        usernames: string[];
    }): Promise<Map<string, any> | null>;

    getUserByEmailOrName(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        email?: string;
        userName: string;
    }): Promise<any>;

    getUserById(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        userId: string;
    }): Promise<any | null>;

    /**
     * Resolves the real PR/MR author from a webhook payload when the payload
     * itself does not carry an enriched author object. Currently only GitLab
     * needs this — other providers expose the author directly in `mapUsers`.
     */
    resolveMrAuthorFromWebhookPayload?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        payload: any;
    }): Promise<any | null>;

    getCurrentUser(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<any | null>;

    markReviewCommentAsResolved(params: any): Promise<any | null>;
    getPullRequestReviewComments(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequestReviewComment[] | null>;
    getPullRequestsByRepository(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: {
            id: string;
            name: string;
            project?: { id?: string; name?: string };
        };
    }): Promise<any[]>;

    getPullRequestReviewThreads(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequestReviewComment[] | null>;

    /**
     * The ids of Kody's root comments whose thread has at least one reply, in
     * the format `suggestion.comment.id` is saved in. Null when the host could
     * not be read. OPTIONAL: Forgejo has no reply threads.
     */
    getAnsweredReviewThreadRootIds?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<Set<string> | null>;

    hasCurrentApproval?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; fullName?: string };
        prNumber: number;
        reviewNodeId: string;
        headSha: string;
    }): Promise<boolean | null>;

    getListOfValidReviews(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<any[] | null>;

    getPullRequestsWithChangesRequested(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
    }): Promise<PullRequestsWithChangesRequested[] | null>;

    getPullRequestAuthors(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        determineBots?: boolean;
        // Fail rather than answer [] when the provider cannot tell "no recent
        // author" from "not loaded yet". For callers that revoke on absence.
        requireLoaded?: boolean;
    }): Promise<PullRequestAuthor[]>;

    // Which of these ids opened a pull request on the configured repositories
    // in the recent window, asked of the provider rather than stored PRs.
    // Optional: providers without it cannot confirm absence this way.
    findRecentPullRequestAuthors?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        authorIds: string[];
    }): Promise<PullRequestAuthor[]>;

    /**
     * Approves the PR unless Kody's approval already stands. Answers
     * `APPROVAL_KEEPS_BEING_REMOVED` when it left the approval off because
     * the host keeps removing it.
     */
    checkIfPullRequestShouldBeApproved(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
    }): Promise<any | null>;

    deleteWebhook(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<void>;

    isWebhookActive(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
    }): Promise<boolean>;

    /**
     * Makes sure each given repository has the Kodus webhook, creating it
     * where missing. Touches only these repositories, never removes a hook,
     * and reports per repository instead of throwing.
     */
    ensureRepositoryWebhooks(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositories: Repositories[];
    }): Promise<WebhookSetupResult>;

    /**
     * Read-only check of what the stored credential can do on one selected
     * repository. Never throws; anything the provider does not report is
     * `unknown`. Optional so a provider without it degrades to `unknown`.
     */
    /**
     * Whether one user can push to the repository (GitLab: Developer or
     * above; GitHub: write or admin). Undefined when the provider can't say.
     */
    userCanWrite?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name?: string; owner?: string };
        userId?: string | number;
        /** GitHub reads the permission by login. */
        login?: string;
    }): Promise<boolean | undefined>;

    /**
     * A pull request comment as the provider stores it: who wrote it, the
     * text and the PR number. Null when the repository has no such comment,
     * undefined when the provider could not say.
     */
    readComment?(params: ReadCommentParams): Promise<StoredComment | null | undefined>;

    /**
     * The default branch and the commit at its head, read from the Git API.
     * Null when the repository or the branch is not there (empty repo).
     * Optional: a provider without it cannot set up a Kody Runtime environment.
     */
    getDefaultBranchHead?(params: {
        branch?: string;
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
    }): Promise<{ branch: string; sha: string } | null>;

    /**
     * How `head` stands against `base` (the compare API, `base...head`): the true merge base of the two and how many commits `base`
     * has that `head` does not. Null when the commits are not there. Optional: a provider without it gives the Runtime no drift.
     */
    compareCommits?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
        base: string;
        head: string;
    }): Promise<{ mergeBase: string; behindBy: number } | null>;

    /**
     * The last commits that changed `path`, newest first, up to the commit `ref`. Empty when there are none there, null when they cannot be read.
     * Optional: a provider without it leaves the Runtime's planner without the file's history.
     */
    listFileCommits?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
        path: string;
        ref: string;
        limit: number;
    }): Promise<Array<{ sha: string; date?: string; message: string }> | null>;

    /**
     * The commit a submodule's gitlink pins at `path` in an exact commit, or
     * null when that path is not a submodule there.
     */
    getSubmoduleAtRef?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: {
            id: string;
            name: string;
            owner?: string;
            fullName?: string;
        };
        path: string;
        ref: string;
    }): Promise<{ sha: string } | null>;

    /**
     * One file's text at an exact commit (no branch fallback), or null when the
     * file is not there. Larger than maxBytes is an error, never a truncation.
     */
    getFileContentAtRef?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: {
            id: string;
            name: string;
            owner?: string;
            fullName?: string;
        };
        path: string;
        ref: string;
        maxBytes: number;
    }): Promise<string | null>;

    /**
     * Several files at an exact commit in one platform call per batch. Answers
     * only the paths it settled exactly as getFileContentAtRef would (text, or
     * null when not there); the rest are read with getFileContentAtRef.
     */
    getFilesContentAtRef?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
        paths: string[];
        ref: string;
        maxBytes: number;
    }): Promise<Map<string, string | null>>;

    /**
     * One commit's archive for the Kody Runtime source ticket, downloaded with
     * the connection's stored credential (never returned, never logged). A
     * connection the platform cannot download with throws
     * RepositoryDownloadTokenError('unsupported_auth'). Optional: a provider
     * without it cannot serve the Runtime a repository.
     */
    streamRepositoryArchive?(
        params: RepositoryArchiveRequest,
    ): Promise<RepositoryArchiveAnswer>;

    /**
     * The connection's API host (lowercase, no scheme), read from the product's
     * own records without calling the platform: the source scope binds a staged
     * archive to it, so a reconnection to another server never reuses one.
     */
    repositorySourceApiHost?(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string>;

    /**
     * The forge's own short-lived signed URL for one commit's archive, which
     * carries no credential of the connection (RepositoryArchiveLinkAnswer).
     * Optional: a provider without it always serves the archive through
     * streamRepositoryArchive.
     */
    repositoryArchiveLink?(
        params: RepositoryArchiveRequest,
    ): Promise<RepositoryArchiveLinkAnswer>;

    diagnoseRepositoryAccess?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; fullName?: string };
    }): Promise<RepositoryAccessDiagnosis>;

    formatReviewCommentBody(params: {
        suggestion: any;
        repository: { name: string; language: string };
        includeHeader?: boolean;
        includeFooter?: boolean;
        language?: string;
        organizationAndTeamData: OrganizationAndTeamData;
        suggestionCopyPrompt?: boolean;
    }): Promise<string>;

    getRepositoryTree(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
    }): Promise<TreeItem[]>;

    getRepositoryTreeByDirectory(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
        directoryPath?: string;
    }): Promise<TreeItem[]>;

    updateResponseToComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        parentId: string;
        commentId: string;
        body: string;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<any | null>;

    isDraftPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<boolean>;

    updateHumanReviewLabel?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        name: string;
        add: boolean;
        evaluatedAt?: Date;
    }): Promise<void | 'dismissed'>;

    getReviewStatusByPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequestReviewState | null>;

    /**
     * Where Kody's own approval stands, and whether the host took it away on
     * its own when the branch moved (#3101). Absent where the host's history
     * cannot tell an automatic removal from a person's (Bitbucket Data Center).
     */
    getOwnApprovalState?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        /** The head Kody last approved by our records, when a host's history
         *  cannot show an approval Kody's account withdrew (Bitbucket Cloud). */
        lastApprovedHeadSha?: string;
    }): Promise<OwnApprovalState | null>;

    /**
     * Whether the host removed Kody's approval of the live head so often that
     * another one would not last. Only GitHub does it (its merge-base
     * dismissal); absent elsewhere. Null when the history could not be read.
     */
    approvalKeepsBeingRemoved?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<boolean | null>;

    dismissOwnPullRequestApprovals?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        reason: string;
    }): Promise<number>;
    /** Whether an account, as a webhook names it, is the one Kody acts as. */
    isOwnAccount?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        account: HostAccount;
    }): Promise<boolean>;
    /**
     * Withdraws Kody's own "changes requested" without approving. Returns how
     * many requests it withdrew. Absent on a host where a change request
     * leaves no review state (GitLab: a thread only).
     */
    dismissOwnPullRequestChangeRequests?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        reason: string;
    }): Promise<number>;

    addReactionToPR?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name?: string };
        prNumber: number;
        reaction: Reaction;
    }): Promise<void>;

    addReactionToComment?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name?: string };
        prNumber: number;
        commentId: number;
        reaction: Reaction;
    }): Promise<void>;

    removeReactionsFromPR?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name?: string };
        prNumber: number;
        reactions: Reaction[];
    }): Promise<void>;

    removeReactionsFromComment?(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name?: string };
        prNumber: number;
        commentId: number;
        reactions: Reaction[];
    }): Promise<void>;
}
