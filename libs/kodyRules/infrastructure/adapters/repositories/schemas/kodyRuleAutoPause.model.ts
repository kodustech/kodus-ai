import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

import { RELEASE_INDEX } from '@libs/core/infrastructure/database/mongo/release-indexes/release-index-definitions';
import {
    IKodyRuleAutoPauseRecord,
    KodyRuleAutoPauseState,
    KodyRulesOrigin,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

/**
 * Every automatic pause of a Kody Rule, kept after the rule is resumed or
 * deleted (no TTL). Written by the auto-pause cron, closed on resume.
 */
@Schema({ collection: 'kodyRuleAutoPauses', timestamps: true })
export class KodyRuleAutoPauseModel implements IKodyRuleAutoPauseRecord {
    @Prop({ type: String, required: true })
    public organizationId: string;

    @Prop({ type: String, required: true })
    public ruleId: string;

    @Prop({ type: String, required: true })
    public ruleTitle: string;

    @Prop({ type: String, required: true })
    public repositoryId: string;

    @Prop({ type: String, default: null })
    public directoryId: string | null;

    @Prop({ type: String, default: null })
    public origin: KodyRulesOrigin | null;

    @Prop({ type: String, required: true })
    public state: KodyRuleAutoPauseState;

    @Prop({ type: Date, required: true })
    public pausedAt: Date;

    @Prop({ type: Date, required: true })
    public windowStart: Date;

    @Prop({ type: Date, required: true })
    public windowEnd: Date;

    @Prop({ type: Number, required: true })
    public triggers: number;

    @Prop({ type: Number, required: true })
    public implemented: number;

    @Prop({ type: Number, required: true })
    public rate: number;

    @Prop({ type: Number, required: true })
    public thumbsUp: number;

    @Prop({ type: Number, required: true })
    public thumbsDown: number;

    @Prop({ type: Date, default: null })
    public lastEvaluatedAt?: Date | null;

    @Prop({ type: Date, default: null })
    public lastFiredAt?: Date | null;

    @Prop({ type: Date, default: null })
    public resumedAt: Date | null;

    @Prop({ type: Object, default: null })
    public resumedBy: { userId: string; userEmail: string } | null;
}

export const KodyRuleAutoPauseSchema = SchemaFactory.createForClass(
    KodyRuleAutoPauseModel,
);

KodyRuleAutoPauseSchema.index(
    RELEASE_INDEX.oneAutoPauseRecordPerPause.key,
    RELEASE_INDEX.oneAutoPauseRecordPerPause.options,
);
KodyRuleAutoPauseSchema.index(
    RELEASE_INDEX.autoPauseHistoryByOrganization.key,
    RELEASE_INDEX.autoPauseHistoryByOrganization.options,
);
