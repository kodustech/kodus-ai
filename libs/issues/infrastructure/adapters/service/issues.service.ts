import { Injectable, Inject } from '@nestjs/common';

import { GetIssuesByFiltersDto } from '@libs/core/domain/dtos/get-issues-by-filters.dto';
import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';

import {
    IIssuesRepository,
    ISSUES_REPOSITORY_TOKEN,
    AddScanOccurrenceParams,
    FoldScanIssueParams,
    MarkScanFindingsSeenParams,
    RecordScanFindingsSeenAtParams,
    ScanFindingProof,
    OpenScanFinding,
    NewScanFindingOwner,
    OpenScanFindingVerdict,
    OpenScanFindingArea,
    ResolveUnseenScanFindingsParams,
    ScanRepositoryScope,
    ScanFindingOutcome,
    ScanFindingUpsert,
} from '@libs/issues/domain/contracts/issues.repository';
import { IIssuesService } from '@libs/issues/domain/contracts/issues.service.contract';
import { IssuesEntity } from '@libs/issues/domain/entities/issues.entity';
import {
    IIssue,
    IIssueAgreement,
    IIssueDismissal,
} from '@libs/issues/domain/interfaces/issues.interface';
import { IContributingSuggestion } from '@libs/issues/domain/interfaces/kodyIssuesManagement.interface';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';

@Injectable()
export class IssuesService implements IIssuesService {
    constructor(
        @Inject(ISSUES_REPOSITORY_TOKEN)
        private readonly issuesRepository: IIssuesRepository,
    ) {}

    getNativeCollection() {
        return this.issuesRepository.getNativeCollection();
    }

    /**
     * `language` is `required: true` on the schema, and Mongoose treats an EMPTY
     * STRING as absent — so a provider that reports no language for a repository
     * (Bitbucket returns `language: ""`) makes every issue from that repository
     * fail validation and vanish. Measured in production: 17 rejections across 6
     * organizations in two hours, each one an issue the customer never got, with
     * nothing in the UI to say so.
     *
     * Normalising here rather than at the call sites is the point. Two callers
     * write issues today and only one of them defended itself (with this exact
     * `'unknown'`), which is how the other three paths shipped unguarded; a rule
     * that lives on the boundary cannot be forgotten by the next caller.
     *
     * `'unknown'` is deliberately the same word the surviving call site already
     * used, so the stored values stay one vocabulary.
     */
    async create(issue: Omit<IIssue, 'uuid'>): Promise<IssuesEntity> {
        return this.issuesRepository.create({
            ...issue,
            language: issue.language?.trim() || 'unknown',
        });
    }

    //#region Find
    async resolveOpenReviewIssues(
        organizationId: string,
        repositoryId: string,
        ids: string[],
    ): Promise<void> {
        await this.issuesRepository.resolveOpenReviewIssues(
            organizationId,
            repositoryId,
            ids,
        );
    }

    async findByFileAndStatus(
        organizationId: string,
        repositoryId: string,
        filePath: string | string[],
        status?: IssueStatus,
    ): Promise<IssuesEntity[] | null> {
        return this.issuesRepository.findByFileAndStatus(
            organizationId,
            repositoryId,
            filePath,
            status,
        );
    }

    async findById(uuid: string): Promise<IssuesEntity | null> {
        return await this.issuesRepository.findById(uuid);
    }

    async findOne(filter?: Partial<IIssue>): Promise<IssuesEntity | null> {
        return this.issuesRepository.findOne(filter);
    }

    async find(organizationId: string): Promise<IssuesEntity[]> {
        return await this.issuesRepository.find(organizationId);
    }

    async findByFilters(
        filter?: GetIssuesByFiltersDto,
    ): Promise<IssuesEntity[]> {
        return await this.issuesRepository.findByFilters(filter);
    }

    async count(filter?: GetIssuesByFiltersDto): Promise<number> {
        return await this.issuesRepository.count(filter);
    }
    //#endregion

    //#region Update
    async update(
        issue: IssuesEntity,
        updateData: Partial<IIssue>,
    ): Promise<IssuesEntity | null> {
        return this.issuesRepository.update(issue, updateData);
    }

    async updateLabel(
        uuid: string,
        label: LabelType,
    ): Promise<IssuesEntity | null> {
        return this.issuesRepository.updateLabel(uuid, label);
    }

    async updateSeverity(
        uuid: string,
        severity: SeverityLevel,
    ): Promise<IssuesEntity | null> {
        return this.issuesRepository.updateSeverity(uuid, severity);
    }
    async updateStatus(
        uuid: string,
        status: IssueStatus,
    ): Promise<IssuesEntity | null> {
        return this.issuesRepository.updateStatus(uuid, status);
    }

    async dismissScanIssue(
        uuid: string,
        dismissal: IIssueDismissal,
    ): Promise<IssuesEntity | null> {
        return this.issuesRepository.dismissScanIssue(uuid, dismissal);
    }

    async agreeScanIssue(
        uuid: string,
        agreement: IIssueAgreement,
    ): Promise<void> {
        return this.issuesRepository.agreeScanIssue(uuid, agreement);
    }

    async withdrawScanIssueAgreement(
        uuid: string,
        userId: string,
    ): Promise<void> {
        return this.issuesRepository.withdrawScanIssueAgreement(uuid, userId);
    }

    async reopenScanIssue(uuid: string): Promise<IssuesEntity | null> {
        return this.issuesRepository.reopenScanIssue(uuid);
    }

    async updateStatusByIds(
        uuids: string[],
        status: IssueStatus,
    ): Promise<IssuesEntity[] | null> {
        return this.issuesRepository.updateStatusByIds(uuids, status);
    }
    //#endregion

    async addContributingSuggestions(
        uuid: string,
        suggestions: IContributingSuggestion[],
        organizationId: string,
    ): Promise<IssuesEntity | null> {
        return this.issuesRepository.addContributingSuggestions(
            uuid,
            suggestions,
            organizationId,
        );
    }

    /** Same `language` rule as `create`, for the same reason. */
    async upsertScanFinding(finding: ScanFindingUpsert): Promise<{
        issue: IssuesEntity;
        outcome: ScanFindingOutcome;
        dismissalLapsed?: { until: string };
    }> {
        return this.issuesRepository.upsertScanFinding({
            ...finding,
            language: finding.language?.trim() || 'unknown',
        });
    }

    async findOpenScanFindingAreas(
        params: ScanRepositoryScope,
    ): Promise<OpenScanFindingArea[]> {
        return this.issuesRepository.findOpenScanFindingAreas(params);
    }

    async findOpenScanFindings(
        params: ScanRepositoryScope,
    ): Promise<OpenScanFinding[]> {
        return this.issuesRepository.findOpenScanFindings(params);
    }

    async findNewScanFindingOwners(
        params: ScanRepositoryScope & { since: string },
    ): Promise<NewScanFindingOwner[]> {
        return this.issuesRepository.findNewScanFindingOwners(params);
    }

    async findOpenScanFindingVerdicts(
        params: ScanRepositoryScope,
    ): Promise<OpenScanFindingVerdict[]> {
        return this.issuesRepository.findOpenScanFindingVerdicts(params);
    }

    async markScanFindingsSeen(
        params: MarkScanFindingsSeenParams,
    ): Promise<{ sighted: number; reopened: number }> {
        return this.issuesRepository.markScanFindingsSeen(params);
    }

    async findScanFindingProofsBefore(
        params: ScanRepositoryScope & { commitSha: string },
    ): Promise<ScanFindingProof[]> {
        return this.issuesRepository.findScanFindingProofsBefore(params);
    }

    async recordScanFindingsSeenAt(
        params: RecordScanFindingsSeenAtParams,
    ): Promise<void> {
        return this.issuesRepository.recordScanFindingsSeenAt(params);
    }

    async addScanFindingOccurrence(
        params: AddScanOccurrenceParams,
    ): Promise<{ issue: IssuesEntity; outcome: ScanFindingOutcome } | null> {
        return this.issuesRepository.addScanFindingOccurrence(params);
    }

    async foldScanIssueInto(params: FoldScanIssueParams): Promise<boolean> {
        return this.issuesRepository.foldScanIssueInto(params);
    }

    async markScanIssuesConsolidated(
        params: ScanRepositoryScope & { fingerprints: string[]; at: string },
    ): Promise<void> {
        return this.issuesRepository.markScanIssuesConsolidated(params);
    }

    async changedSince(organizationId: string, since: Date): Promise<boolean> {
        return this.issuesRepository.changedSince(organizationId, since);
    }

    async resolveUnseenScanFindings(
        params: ResolveUnseenScanFindingsParams,
    ): Promise<number> {
        return this.issuesRepository.resolveUnseenScanFindings(params);
    }
}
