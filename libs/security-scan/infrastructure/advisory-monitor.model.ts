import type { Source } from '../domain/application-report';
import { RELEASE_INDEX } from '@libs/core/infrastructure/database/mongo/release-indexes/release-index-definitions';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { PackageNotices } from '../domain/npm-advisories';
import type { SecurityScanRecord } from '../domain/security-scan.types';

@Schema({ collection: 'security_scan_advisory_monitors', timestamps: true })
export class AdvisoryMonitorModel {
    @Prop({ type: String }) _id: string;
    @Prop({ type: String, required: true }) organizationId: string;
    @Prop({ type: String, required: true }) teamId: string;
    @Prop({ type: Object, required: true })
    repository: SecurityScanRecord['repository'];
    @Prop({ type: String, required: true }) userId: string;
    @Prop({ type: Date, required: true }) nextCheck: Date;
    @Prop({ type: Object }) merge?: {
        advanced?: boolean;
        sha: string;
        number: number;
        url: string;
        at: Date;
    };
    @Prop({ type: [String], default: undefined }) lockPaths?: string[];
    @Prop({ type: Object }) refreshed?: {
        scanId: string;
        sha: string;
        source: Source;
    };
    @Prop({ type: [Object], default: undefined }) fixes?: {
        number: number;
        url: string;
        ids: string[];
        sha: string;
    }[];
    @Prop({ type: String }) claim?: string;
    @Prop({ type: String }) scanId?: string;
    @Prop({ type: Date }) checkedAt?: Date;
    @Prop({ type: Boolean }) failed?: boolean;
    @Prop({ type: Boolean }) partial?: boolean;
    @Prop({ type: [Object], default: undefined }) packages?: PackageNotices[];
}
export const AdvisoryMonitorSchema =
    SchemaFactory.createForClass(AdvisoryMonitorModel);

const due = RELEASE_INDEX.advisoryMonitorsDue;
AdvisoryMonitorSchema.index(due.key, due.options);

AdvisoryMonitorSchema.index(
    RELEASE_INDEX.fixMonitorsByRepo.key,
    RELEASE_INDEX.fixMonitorsByRepo.options,
);
