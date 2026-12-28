import {
    IKodyRule,
    IKodyRuleAutoPause,
    IKodyRuleAutoPauseRecord,
} from '../interfaces/kodyRules.interface';

/**
 * The still-open history record of a rule's auto-pause. Built from named
 * fields only: a pause read back from Mongo may carry others.
 */
export function autoPauseRecord(
    organizationId: string,
    rule: Partial<
        Pick<IKodyRule, 'title' | 'repositoryId' | 'directoryId' | 'origin'>
    > & { uuid: string },
    autoPause: IKodyRuleAutoPause,
): IKodyRuleAutoPauseRecord {
    return {
        organizationId,
        ruleId: rule.uuid,
        ruleTitle: rule.title ?? '',
        repositoryId: rule.repositoryId || 'global',
        directoryId: rule.directoryId || null,
        origin: rule.origin ?? null,
        state: autoPause.state,
        pausedAt: autoPause.pausedAt,
        windowStart: autoPause.windowStart,
        windowEnd: autoPause.windowEnd,
        triggers: autoPause.triggers,
        implemented: autoPause.implemented,
        rate: autoPause.rate,
        thumbsUp: autoPause.thumbsUp,
        thumbsDown: autoPause.thumbsDown,
        ...(autoPause.lastEvaluatedAt !== undefined && {
            lastEvaluatedAt: autoPause.lastEvaluatedAt,
        }),
        ...(autoPause.lastFiredAt !== undefined && {
            lastFiredAt: autoPause.lastFiredAt,
        }),
        resumedAt: null,
        resumedBy: null,
    };
}
