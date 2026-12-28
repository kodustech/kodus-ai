import type { ImplementationCheckRecord } from '@libs/platformData/domain/pullRequests/implementation-status';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { PriorityStatus } from '@libs/platformData/domain/pullRequests/enums/priorityStatus.enum';
import {
    ICommit,
    IApprovalReasonDeliveryFailure,
    IKodyChangeRequest,
} from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import { ReviewModeResponse } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { CoreDocument } from '@libs/core/infrastructure/repositories/model/mongodb';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { RELEASE_INDEX } from '@libs/core/infrastructure/database/mongo/release-indexes/release-index-definitions';

@Schema({
    collection: 'pullRequests',
    timestamps: true,
})
export class PullRequestsModel extends CoreDocument {
    /** Set by mongoose (`timestamps: true`); declared so filters, sorts and
     *  writes that name them type-check. Emits nothing. */
    declare createdAt?: Date;
    declare updatedAt?: Date;

    @Prop({ type: Object, required: false, default: null })
    public approvalReasonDeliveryFailure?: IApprovalReasonDeliveryFailure | null;

    /** Retained after a clear so a late older failure cannot reappear. */
    @Prop({ type: String, required: false })
    public approvalReasonDeliveryUpdatedAt?: string;

    /** Absent, never null, on a PR Kody is not requesting changes on. */
    @Prop({ type: Object, required: false })
    public kodyChangeRequest?: IKodyChangeRequest;

    @Prop({ type: String, required: true })
    public title: string;

    @Prop({ type: String, required: false })
    public status: string;

    @Prop({ type: Number, required: true })
    public number: number;

    @Prop({ type: Boolean, required: false })
    public merged: boolean;

    // Whether the LAST review of this PR ran in heavy mode. Surfaced as a
    // badge in the PRs list.
    @Prop({ type: Boolean, required: false })
    public heavy?: boolean;

    // Saved while the code host refused the credential: the files and
    // commits were not read, and the next event of the PR reads them.
    @Prop({ type: Boolean, required: false })
    public filesPending?: boolean;

    @Prop({ type: String, required: false })
    public url: string;

    @Prop({ type: String, required: false })
    public baseBranchRef: string;

    @Prop({ type: String, required: false })
    public headBranchRef: string;

    @Prop({ type: String, required: false })
    public openedAt: string;

    @Prop({ type: String, required: false })
    public closedAt: string;

    /** Last time the state reconciliation compared this PR with its provider. */
    @Prop({ type: Date, required: false })
    public stateCheckedAt?: Date;

    @Prop({ type: Object, required: false })
    public repository: {
        id: string;
        name: string;
        fullName: string;
        language: string;
        url: string;
        createdAt: string;
        updatedAt: string;
    };

    // files is optional with a default of [] so partial updates
    // (e.g. bumping status/merged without re-sending the full payload)
    // do not crash with "Path 'files' is required" validation errors.
    @Prop({ type: Array, required: false, default: [] })
    public files: Array<{
        id: string;
        sha?: string;
        path: string;
        filename: string;
        previousName: string;
        status: string;
        createdAt: string;
        updatedAt: string;
        added?: number;
        deleted?: number;
        changes?: number;
        patchTruncated?: boolean;
        reviewMode: ReviewModeResponse;
        codeReviewModelUsed: {
            generateSuggestions: string;
            safeguard: string;
        };
        suggestions: Array<{
            id: string;
            relevantFile: string;
            language: string;
            suggestionContent: string;
            existingCode: string;
            improvedCode: string;
            oneSentenceSummary: string;
            fullExplanation?: string;
            relevantLinesStart: number;
            relevantLinesEnd: number;
            label: string;
            severity: string;
            rankScore: number;
            // Provenance for deterministic findings. The @Prop above is an
            // untyped Array, so this persists as written — it is declared here
            // to keep the stored shape documented rather than incidental.
            evidence?: {
                source: string;
                ruleId?: string;
                ruleUrl?: string;
                analyzerSeverity?: string;
            };
            priorityStatus: PriorityStatus;
            deliveryStatus: DeliveryStatus;
            executionId?: string;
            brokenKodyRulesIds?: string[];
            implementationStatus: {
                type: string;
                default: 'not_implemented';
                enum: [
                    'implemented',
                    'partially_implemented',
                    'not_implemented',
                ];
            };
            // The last implementation check that looked at the suggestion.
            implementationCheck?: ImplementationCheckRecord;
            // The custom agent that made the finding (#2172).
            customAgent?: {
                id: string;
                name: string;
                color?: string;
            };
            // PR-level suggestion that delivered it, for a `single-comment`
            // agent: the finding has no comment of its own (#2964).
            singleCommentId?: string;
            comment: {
                id: number;
                pullRequestReviewId: number;
            };
            createdAt: string;
            updatedAt: string;
        }>;
    }>;

    @Prop({ type: Number, required: false })
    public totalAdded: number;

    @Prop({ type: Number, required: false })
    public totalDeleted: number;

    @Prop({ type: Number, required: false })
    public totalChanges: number;

    @Prop({ type: String, required: false })
    public provider: string;

    @Prop({
        type: { id: String, username: String, name: String, email: String },
        required: false,
    })
    public user: {
        id: string;
        username: string;
        name?: string;
        email?: string;
    };

    @Prop({ type: [{ id: String, username: String }], required: false })
    public reviewers: Array<{
        id: string;
        username: string;
    }>;

    @Prop({ type: [{ id: String, username: String }], required: false })
    public assignees: Array<{
        id: string;
        username: string;
    }>;

    @Prop({ type: String, required: true })
    public organizationId: string;

    @Prop({ type: Array, required: false })
    public commits: Array<ICommit>;

    @Prop({ type: Boolean, required: false })
    public syncedEmbeddedSuggestions: boolean;

    @Prop({ type: Boolean, required: false })
    public syncedWithIssues: boolean;

    @Prop({ type: Array, required: false })
    public prLevelSuggestions: Array<{
        id: string;
        relevantFile?: string;
        repeatClaim?: string;
        repeatClaims?: Array<{ file: string; claim: string }>;
        suggestionContent: string;
        fullExplanation?: string;
        oneSentenceSummary: string;
        label: LabelType;
        severity?: SeverityLevel;
        brokenKodyRulesIds?: string[];
        priorityStatus?: PriorityStatus;
        deliveryStatus: DeliveryStatus;
        executionId?: string;
        comment?: {
            id: number;
            pullRequestReviewId: number;
        };
        createdAt?: string;
        updatedAt?: string;
    }>;

    @Prop({ type: Boolean, required: true, default: false })
    public isDraft: boolean;
}

/**
 * The index that reaches an organization's open pull requests. Named here so
 * queries that hint it and the definition below cannot drift apart.
 */
export const OPEN_PULL_REQUESTS_INDEX =
    'idx_org_status_merged_openedAt_for_awaiting';

/**
 * The index behind the Reviews title search. It holds every field that search
 * reads, so the search never loads a PR document.
 */
export const PULL_REQUEST_TITLE_INDEX = 'idx_org_title_repo_number';
export const KODY_CHANGE_REQUEST_INDEX = 'idx_org_kody_change_request';

export const PullRequestsSchema =
    SchemaFactory.createForClass(PullRequestsModel);

// Índice único para prevenir duplicação de PRs
// Garante que não haverá dois PRs com mesmo número + repositório + organização
// Usa repository.id (imutável) ao invés de name (pode ser renomeado)
PullRequestsSchema.index(
    { 'number': 1, 'repository.id': 1, 'organizationId': 1 },
    {
        unique: true,
        sparse: false,
        name: 'number_1_repository.id_1_organizationId_1',
    },
);

// Índice de busca por repository.name (para queries que usam nome)
PullRequestsSchema.index(
    { 'number': 1, 'repository.name': 1, 'organizationId': 1 },
    { name: 'idx_number_repo_name_org' },
);

// PR Decision Memory (issue #1313): findSuggestionsByPRAndFilenames and
// findPrLevelSuggestionsByPR run on EVERY review round of EVERY PR, matching
// on repository.fullName (not .name/.id) because that's the only stable repo
// identifier the review pipeline context carries at that stage. Without this
// index those two aggregations fall back to a collection scan. Create with
// `{ background: true }` on large prod collections.
PullRequestsSchema.index(
    { 'number': 1, 'repository.fullName': 1, 'organizationId': 1 },
    { name: 'idx_number_repo_fullname_org' },
);

// Watermark da ingestão analítica varre por `(updatedAt, _id)` ASC como
// tupla — ver `PullRequestIngestionService.readWatermark` pra racional.
// Compound `{ updatedAt: 1, _id: 1 }` serve tanto o filtro range quanto
// o sort sem in-memory sort.
// Em prod criar `{ background: true }` antes de virar a flag do cockpit
// (autoIndex pode travar startup em coleções grandes).
PullRequestsSchema.index(
    { updatedAt: 1, _id: 1 },
    { name: 'idx_updatedAt_for_analytics_ingestion' },
);

// Backfill chunked walks `createdAt` ASC in fixed windows (each PR lands
// in exactly one window). Without this index the per-window query falls
// back to in-memory sort and risks blowing memory on large collections.
PullRequestsSchema.index(
    { createdAt: 1 },
    { name: 'idx_createdAt_for_analytics_backfill' },
);

// PR-dashboard segment facets count DISTINCT PRs that delivered a suggestion
// (see PullRequestsRepository.countDeliveredPullRequests). The document-level
// countDocuments needs this multikey index to resolve the org + delivery match
// from the index instead of a full collection scan + files×suggestions unwind
// (multi-second at scale). Multikey on the nested files→suggestions path.
// Em prod criar com `{ background: true }` antes de virar a flag (autoIndex
// pode travar startup em coleções grandes).
PullRequestsSchema.index(
    { 'organizationId': 1, 'files.suggestions.deliveryStatus': 1 },
    { name: 'idx_org_files_suggestions_delivery' },
);

// "Find suggestions by rule" (kody-rules screen) filters PRs by a broken-rule
// id. Without this index the query scanned the whole org and unwound
// files×suggestions to find the few PRs referencing the rule. Multikey on the
// nested files→suggestions→brokenKodyRulesIds path. Em prod criar com
// `{ background: true }` (autoIndex pode travar startup em coleções grandes).
PullRequestsSchema.index(
    { 'organizationId': 1, 'files.suggestions.brokenKodyRulesIds': 1 },
    { name: 'idx_org_broken_kody_rules' },
);

// Token Usage repository filter: findNumbersByRepositoryId resolves a repo to
// its PR numbers (org + repository.id, bounded by createdAt, newest first,
// projecting only `number`). This compound covers the filter, the sort, and
// the projection so the scope resolution stays index-only. Create with
// `{ background: true }` on large prod collections before enabling the filter.
PullRequestsSchema.index(
    { 'organizationId': 1, 'repository.id': 1, 'createdAt': -1, 'number': 1 },
    { name: 'idx_org_repo_createdAt_number_for_token_usage' },
);

// "Awaiting review" facet + daily digest: findOpenPullRequestKeysOpenedSince
// scans open PRs for the org (status ≠ closed, not merged, openedAt ≥ cutoff).
// Without this the match was a collection scan that grew with the org. Leading
// on organizationId (equality) then the open-state fields keeps it index-bound.
// Create with `{ background: true }` on large prod collections.
// Defined in release-index-definitions.ts, which the index migration builds too.
PullRequestsSchema.index(
    RELEASE_INDEX.pullRequestsBySeatAuthor.key,
    RELEASE_INDEX.pullRequestsBySeatAuthor.options,
);

PullRequestsSchema.index(
    { organizationId: 1, status: 1, merged: 1, openedAt: 1 },
    { name: OPEN_PULL_REQUESTS_INDEX },
);

// The approval cron lists, on every pass, the PRs of an organization that
// carry Kody's change request (findOpenPullRequestsWithKodyChangeRequest).
// Partial on the marker, so it holds only those few PRs and the list never
// reads an organization's whole history. `status` is in the key because a PR
// closed with the request standing keeps its marker: the list must not walk
// those. Building it still walks the collection once: create it ahead of the
// deploy on large collections.
PullRequestsSchema.index(
    { 'organizationId': 1, 'status': 1, 'kodyChangeRequest.requestedAt': 1 },
    {
        name: KODY_CHANGE_REQUEST_INDEX,
        partialFilterExpression: {
            'kodyChangeRequest.requestedAt': { $exists: true },
        },
    },
);

// Title search on the Reviews screen (findPRNumbersByTitleAndOrganization): an
// unanchored, case-insensitive match over an organization's PR titles that
// returns only (repository.id, number). No other index holds the title, so the
// search fetched every PR document of the organization to read it. This one
// covers the query: the titles are scanned in the index and the documents stay
// on disk.
PullRequestsSchema.index(
    { 'organizationId': 1, 'title': 1, 'repository.id': 1, 'number': 1 },
    { name: PULL_REQUEST_TITLE_INDEX },
);
