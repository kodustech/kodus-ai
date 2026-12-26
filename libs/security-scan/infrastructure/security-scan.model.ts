import type { ReadGap } from '../domain/read-gaps';
import type { RefutedRecord } from '../domain/refuted-findings';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

import { CoreDocument } from '@libs/core/infrastructure/repositories/model/mongodb';

import {
    ScanReportedFinding,
    ScanUnit,
    ScanUnitProgress,
    SecurityScanBudget,
    SecurityScanCoverage,
    SecurityScanOutcomeCounts,
    SecurityScanSpend,
    SecurityScanStatus,
} from '../domain/security-scan.types';
import type { SecurityScanMode } from '../domain/coverage-ledger';
import { RELEASE_INDEX } from '@libs/core/infrastructure/database/mongo/release-indexes/release-index-definitions';

@Schema({ collection: 'security_scans', timestamps: true })
export class SecurityScanModel extends CoreDocument {
    @Prop({ type: String, required: true })
    public organizationId: string;

    @Prop({ type: String, required: true })
    public teamId: string;

    @Prop({ type: Object, required: true })
    public repository: {
        id: string;
        name: string;
        fullName: string;
        platform: string;
        /**
         * The Git instance (repositoryHost of its URL): an id is only unique
         * on its platform's instance. Empty when the URL is unknown.
         */
        host: string;
        defaultBranch: string;
    };

    @Prop({
        type: String,
        required: true,
        enum: Object.values(SecurityScanStatus),
    })
    public status: SecurityScanStatus;

    /** Empty when the scan runs without a limit. */
    @Prop({ type: Object, default: {} })
    public budget: SecurityScanBudget;

    @Prop({ type: Object, required: true })
    public spend: SecurityScanSpend;

    /**
     * The most the scan may have been billed: raised before each request
     * leaves, and set when a slice hands the scan on (requests it gave up on
     * still in flight at their reservation). A slice starts from it when it
     * is more than the spend: the one before ended with requests in flight.
     */
    @Prop({ type: Object })
    public committedSpend?: SecurityScanSpend;

    @Prop({ type: String })
    public commitSha?: string;

    @Prop({ type: String })
    public planCommitSha?: string;

    @Prop({ type: [Object], default: [] })
    public units: ScanUnit[];

    @Prop({ type: [Object], default: [] })
    public progress: ScanUnitProgress[];

    @Prop({ type: [Object], default: [] })
    public reported: ScanReportedFinding[];

    @Prop({ type: Object })
    public coverage?: SecurityScanCoverage;

    @Prop({ type: Object })
    public outcome?: SecurityScanOutcomeCounts;

    @Prop({ type: [Object], default: undefined })
    public refutedFindings?: RefutedRecord[];

    @Prop({ type: [String], default: undefined })
    public readGaps?: ReadGap[];

    @Prop({ type: String })
    public modelName?: string;

    @Prop({ type: String })
    public modelId?: string;

    @Prop({ type: Boolean })
    public includeLinkedRepositories?: boolean;
    @Prop({ type: String })
    public contextProfile?: string;

    @Prop({ type: String, maxlength: 2000 })
    public customInstructions?: string;
    @Prop({ type: [String], default: undefined })
    public businessPolicies?: string[];

    @Prop({ type: Object })
    public dataManifest?: import('../domain/data-manifest').DataManifest;
    @Prop({ type: Object })
    public instructionReview?: import('../domain/security-scan.types').SecurityScanRecord['instructionReview'];
    @Prop({ type: [String], default: undefined })
    public analyses?: import('../domain/scan-analyses').Analysis[];

    @Prop({ type: Object })
    public applicationReport?: import('../domain/application-report').ApplicationReport;
    @Prop({ type: [Object], default: undefined })
    public cloudProgress?: import('../domain/security-scan.types').CloudAccountProgress[];
    @Prop({ type: Object })
    public contractReport?: import('../domain/service-contracts').ContractReport;

    @Prop({ type: String })
    public mode?: SecurityScanMode;

    @Prop({ type: String })
    public scheduleId?: string;

    @Prop({ type: Object })
    public requestedBy?: { userId?: string; email?: string };

    @Prop({ type: String })
    public error?: string;

    @Prop({ type: String })
    public startedAt?: string;

    @Prop({ type: String })
    public finishedAt?: string;

    /** `organization:repository` while the scan is queued or running, unset
     *  once it ends: the unique index below allows one active scan per
     *  repository, whatever two requests race. */
    @Prop({ type: String })
    public activeKey?: string;

    /**
     * The job running the scan, and until when its claim holds: two jobs of
     * one scan (a redelivered one beside its continuation) never run at once.
     */
    @Prop({ type: String })
    public runningJobId?: string;

    @Prop({ type: Date })
    public leaseExpiresAt?: Date;

    /**
     * The queued scan's next job, seen unstarted while the scan queue held
     * nothing waiting, and when. Seen again unstarted later, it will never
     * run. Written without touching `updatedAt`.
     */
    @Prop({ type: Object })
    public unstartedJobSeen?: { jobId: string; at: Date };
}

export const SecurityScanSchema =
    SchemaFactory.createForClass(SecurityScanModel);

// Defined in release-index-definitions.ts, which the index migration builds too.
SecurityScanSchema.index(
    RELEASE_INDEX.securityScansRecent.key,
    RELEASE_INDEX.securityScansRecent.options,
);

SecurityScanSchema.index(
    RELEASE_INDEX.oneActiveScanPerRepository.key,
    RELEASE_INDEX.oneActiveScanPerRepository.options,
);
