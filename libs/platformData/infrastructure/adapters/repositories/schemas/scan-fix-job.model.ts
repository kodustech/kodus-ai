import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { RELEASE_INDEX } from '@libs/core/infrastructure/database/mongo/release-indexes/release-index-definitions';
import type { PlatformType } from '@libs/core/domain/enums';

@Schema({ collection: 'scan_fix_jobs' })
export class ScanFixJob {
    @Prop({ type: String }) _id: string;
    @Prop({ type: String }) organizationId: string;
    @Prop({ type: String }) teamId: string;
    @Prop({ type: String }) repositoryId: string;
    @Prop({ type: String }) host: string;
    @Prop({ type: String }) platform: PlatformType;
    @Prop({ type: Number }) number: number;
    @Prop({ type: String }) url: string;
    @Prop({ type: String }) branch: string;
    @Prop({ type: String }) state: 'open' | 'closed' | 'merged';
    @Prop({ type: String }) sha?: string;
    @Prop({ type: Date }) eventAt: Date;
    @Prop({ type: Date }) due?: Date;
    @Prop({ type: Date }) expires: Date;
    @Prop({ type: Number }) attempts: number;
    @Prop({ type: String }) cursor?: string;
    @Prop({ type: String }) claim?: string;
}
export const ScanFixJobSchema = SchemaFactory.createForClass(ScanFixJob);
for (const spec of [RELEASE_INDEX.scanFixDue, RELEASE_INDEX.scanFixExpiry])
    ScanFixJobSchema.index(spec.key, spec.options);
