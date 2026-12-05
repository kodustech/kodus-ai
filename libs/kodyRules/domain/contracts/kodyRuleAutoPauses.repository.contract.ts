import { IKodyRuleAutoPauseRecord } from '../interfaces/kodyRules.interface';

export const KODY_RULE_AUTO_PAUSES_REPOSITORY_TOKEN = Symbol.for(
    'KodyRuleAutoPausesRepository',
);

export interface KodyRuleAutoPauseHistoryQuery {
    organizationId: string;
    /** Only records of these repositories (`global` included); absent = all. */
    repositoryIds?: string[];
    directoryId?: string;
    /** The last record of the previous page. */
    after?: { pausedAt: Date; id: string };
    limit: number;
}

export interface KodyRuleAutoPauseHistoryPage {
    /** Newest first. */
    records: Array<IKodyRuleAutoPauseRecord & { id: string }>;
    /** Every record the query matches, ignoring `after` and `limit`. */
    total: number;
    firstPausedAt: Date | null;
}

export interface IKodyRuleAutoPausesRepository {
    /** Idempotent: a pause already recorded (same rule and pausedAt) is kept. */
    recordPause(record: IKodyRuleAutoPauseRecord): Promise<void>;
    /** Closes the still-open record of that pause; false when none matched. */
    recordResume(input: {
        organizationId: string;
        ruleId: string;
        pausedAt: Date;
        resumedAt: Date;
        resumedBy: IKodyRuleAutoPauseRecord['resumedBy'];
    }): Promise<boolean>;
    findHistory(
        query: KodyRuleAutoPauseHistoryQuery,
    ): Promise<KodyRuleAutoPauseHistoryPage>;
}
