import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { CoreDocument } from '@libs/core/infrastructure/repositories/model/mongodb';
import {
    IContributingSuggestion,
    IRepositoryToIssues,
} from '@libs/issues/domain/interfaces/kodyIssuesManagement.interface';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import {
    IIssue,
    IIssueEvidence,
    IIssueOccurrence,
    IIssueOwner,
    IssueSource,
} from '@libs/issues/domain/interfaces/issues.interface';
import { RELEASE_INDEX } from '@libs/core/infrastructure/database/mongo/release-indexes/release-index-definitions';

@Schema({
    collection: 'issues',
    timestamps: true,
})
export class IssuesModel extends CoreDocument {
    @Prop({ type: String, required: true })
    public title: string;

    @Prop({ type: String, required: true })
    public description: string;

    @Prop({ type: String, required: true })
    public filePath: string;

    @Prop({ type: String, required: true })
    public language: string;

    @Prop({ type: String, required: true })
    public label: LabelType;

    @Prop({ type: String, required: true })
    public severity: SeverityLevel;

    @Prop({ type: String, required: true })
    public status: IssueStatus;

    @Prop({ type: Object, required: true })
    public contributingSuggestions: IContributingSuggestion[];

    @Prop({ type: Object, required: true })
    public repository: IRepositoryToIssues;

    @Prop({ type: String, required: true })
    public organizationId: string;

    @Prop({ type: Object, required: false })
    public owner?: IIssueOwner;

    @Prop({ type: Object, required: false })
    public reporter?: {
        gitId: string;
        username: string;
    };

    @Prop({ type: String, required: false, enum: Object.values(IssueSource) })
    public source?: IssueSource;
    @Prop({ type: [Object], default: undefined })
    public candidateFixes?: IIssue['candidateFixes'];
    @Prop({ type: [Object], default: undefined })
    public verifiedFixes?: IIssue['verifiedFixes'];
    @Prop({ type: [Object], default: undefined })
    public fixChecks?: IIssue['fixChecks'];

    @Prop({ type: String, required: false })
    public fingerprint?: string;

    @Prop({ type: String, required: false })
    public cwe?: string;

    @Prop({ type: String, required: false })
    public vulnerabilityClass?: string;

    @Prop({ type: String, required: false })
    public symbol?: string;

    @Prop({ type: Number, required: false })
    public startLine?: number;

    @Prop({ type: Number, required: false })
    public endLine?: number;

    @Prop({ type: Object, required: false })
    public evidence?: IIssueEvidence;

    @Prop({ type: String, required: false })
    public lastSeenScanId?: string;

    @Prop({ type: String, required: false })
    public lastSeenCommitSha?: string;

    @Prop({ type: String, required: false })
    public lastSeenAt?: string;

    @Prop({ type: String, required: false })
    public resolvedAt?: string;

    @Prop({ type: Number, default: 0 })
    public consecutiveScanMisses?: number;

    @Prop({ type: String })
    public lastMissedScanId?: string;

    @Prop({ type: Object, required: false })
    public dismissal?: IIssue['dismissal'];

    @Prop({ type: [Object], required: false, default: undefined })
    public agreements?: IIssue['agreements'];

    @Prop({ type: [Object], required: false })
    public occurrences?: IIssueOccurrence[];

    @Prop({ type: String, required: false })
    public ownSeverity?: SeverityLevel;

    @Prop({ type: [String], required: false })
    public fingerprintAliases?: string[];

    @Prop({ type: String, required: false })
    public duplicateOf?: string;

    @Prop({ type: String, required: false })
    public consolidatedAt?: string;
}

export const IssuesSchema = SchemaFactory.createForClass(IssuesModel);

// 1. Main - organization + status open
// Whether a cached list is still current (changedSince): the latest write.
// Defined in release-index-definitions.ts, which the index migration builds too.
IssuesSchema.index(
    RELEASE_INDEX.issuesByLatestWrite.key,
    RELEASE_INDEX.issuesByLatestWrite.options,
);

IssuesSchema.index(
    { organizationId: 1, createdAt: -1 },
    {
        partialFilterExpression: { status: 'open' },
        name: 'organization_open',
    },
);

// 2. By repository
IssuesSchema.index(
    { 'organizationId': 1, 'repository.name': 1, 'createdAt': -1 },
    {
        partialFilterExpression: { status: 'open' },
        name: 'organization_repository_open',
    },
);

// 3. Severity high or critical
IssuesSchema.index(
    { organizationId: 1, severity: 1, createdAt: -1 },
    {
        partialFilterExpression: {
            status: 'open',
            severity: { $in: ['critical', 'high'] },
        },
        name: 'organization_severity_high_critical_open',
    },
);

// 4. By label + severity
IssuesSchema.index(
    { organizationId: 1, label: 1, severity: 1, createdAt: -1 },
    {
        partialFilterExpression: { status: 'open' },
        name: 'organization_label_severity_open',
    },
);

// 5. By org/repository, any status. Every index above is partial on
// `status: 'open'`, so reads that don't filter by status (IssuesRepository.find,
// the KODUS_LIST_KODY_ISSUES MCP tool) fell back to a full collection scan.
IssuesSchema.index(
    { 'organizationId': 1, 'repository.name': 1 },
    { name: 'organization_repository_any_status', background: true },
);

// 6. One issue per security-scan finding. The partial filter leaves every
// code-review issue (no fingerprint) out of the uniqueness rule, so the index
// builds on existing data and a concurrent re-scan cannot write a duplicate.
IssuesSchema.index(
    RELEASE_INDEX.oneIssuePerFinding.key,
    RELEASE_INDEX.oneIssuePerFinding.options,
);

// 7. The deep-scan issue that holds a folded place: a finding without an
// issue of its own looks it up by its fingerprint among the aliases.
IssuesSchema.index(
    RELEASE_INDEX.scanIssueByAlias.key,
    RELEASE_INDEX.scanIssueByAlias.options,
);

IssuesSchema.index(
    RELEASE_INDEX.fixIssuesByRepo.key,
    RELEASE_INDEX.fixIssuesByRepo.options,
);

IssuesSchema.index(
    RELEASE_INDEX.openIssuesByFile.key,
    RELEASE_INDEX.openIssuesByFile.options,
);
