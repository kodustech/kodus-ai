import {
    IKodyRule,
    KodyRuleAutoPauseState,
    KodyRulesOrigin,
    KodyRulesStatus,
    KodyRulesType,
    RULE_ACTIVITY_STAMP_INTERVAL_MS,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

import { KodyRuleUsageRow } from '../types';
import { computeRuleState } from './kody-rules-health.helper';

/** Same look-back the Kody Rules page uses to label rule health. */
export const AUTO_PAUSE_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Only rules Kody wrote are paused as unused: a silent hand-written rule may be
 * a guardrail doing its job.
 */
const UNUSED_PAUSE_ORIGINS: ReadonlySet<KodyRulesOrigin | undefined> = new Set([
    KodyRulesOrigin.PAST_REVIEWS,
    KodyRulesOrigin.ONBOARDING_REPO_ANALYSIS,
]);

export type AutoPauseSkipReason =
    | 'not_active'
    | 'setting_off'
    | 'centralized_config'
    | 'memory'
    | 'origin_excluded'
    | 'not_evaluated'
    | 'too_new'
    | 'fired_recently';

export type AutoPauseDecision =
    | { action: 'pause'; state: Exclude<KodyRuleAutoPauseState, 'unused'> }
    /** `silentSince`: start of the stretch with nothing flagged. */
    | { action: 'pause'; state: 'unused'; silentSince: Date }
    | { action: 'skip'; reason: AutoPauseSkipReason };

type DecisionRule = Pick<IKodyRule, 'status'> &
    Partial<
        Pick<
            IKodyRule,
            | 'type'
            | 'origin'
            | 'createdAt'
            | 'resumedAt'
            | 'activityTrackedSince'
            | 'lastEvaluatedAt'
            | 'lastFiredAt'
        >
    >;

/**
 * Whether the auto-pause cron pauses a rule. Cockpit labels a rule `noisy`
 * over `ignored` when both apply, and either one pauses. Otherwise a rule Kody
 * wrote is `unused` when it flagged nothing for 30 days though a review sent
 * it to the model in that time (how often is not counted). Its 30 days run
 * from the latest of creation, last resume and the first activity stamp, so
 * silence from before the stamps existed never counts.
 */
export function decideAutoPause(input: {
    rule: DecisionRule;
    usage: KodyRuleUsageRow | undefined;
    settingOn: boolean;
    /** The rule lives in a config repository, where a pause opens a PR. */
    centralized: boolean;
    now: Date;
}): AutoPauseDecision {
    const { rule, usage, now } = input;
    if (rule.status !== KodyRulesStatus.ACTIVE) {
        return { action: 'skip', reason: 'not_active' };
    }
    if (!input.settingOn) {
        return { action: 'skip', reason: 'setting_off' };
    }
    if (input.centralized) {
        return { action: 'skip', reason: 'centralized_config' };
    }

    const { state } = computeRuleState(usage);
    if (state === 'ignored' || state === 'noisy') {
        return { action: 'pause', state };
    }

    if (rule.type === KodyRulesType.MEMORY) {
        return { action: 'skip', reason: 'memory' };
    }
    if (!UNUSED_PAUSE_ORIGINS.has(rule.origin)) {
        return { action: 'skip', reason: 'origin_excluded' };
    }
    const trackedSince = toTime(rule.activityTrackedSince);
    if (trackedSince === undefined) {
        return { action: 'skip', reason: 'not_evaluated' };
    }
    const windowStart = now.getTime() - AUTO_PAUSE_WINDOW_DAYS * DAY_MS;
    const activeSince = Math.max(
        trackedSince,
        toTime(rule.createdAt) ?? trackedSince,
        toTime(rule.resumedAt) ?? trackedSince,
    );
    if (activeSince > windowStart) {
        return { action: 'skip', reason: 'too_new' };
    }
    const lastEvaluated = toTime(rule.lastEvaluatedAt);
    if (lastEvaluated === undefined || lastEvaluated < windowStart) {
        return { action: 'skip', reason: 'not_evaluated' };
    }
    // The stamp can trail a later finding by up to one interval.
    const lastFired = toTime(rule.lastFiredAt);
    if (
        (lastFired !== undefined &&
            lastFired >= windowStart - RULE_ACTIVITY_STAMP_INTERVAL_MS) ||
        (usage?.triggers ?? 0) > 0
    ) {
        return { action: 'skip', reason: 'fired_recently' };
    }
    return {
        action: 'pause',
        state: 'unused',
        silentSince: new Date(Math.max(activeSince, lastFired ?? activeSince)),
    };
}

/** Mongo hands back stored dates as Date or ISO string; anything else is unset. */
function toTime(value: Date | string | null | undefined): number | undefined {
    if (!value) return undefined;
    const time = new Date(value).getTime();
    return Number.isNaN(time) ? undefined : time;
}

/**
 * Start of the usage window a rule is judged on: the full window, or the last
 * resume when it is more recent, so a resumed rule isn't re-paused on the
 * history that paused it.
 */
export function autoPauseWindowStart(
    now: Date,
    resumedAt: Date | string | null | undefined,
): Date {
    const fullWindow = new Date(
        now.getTime() - AUTO_PAUSE_WINDOW_DAYS * DAY_MS,
    );
    if (!resumedAt) return fullWindow;

    const resumed = new Date(resumedAt);
    if (Number.isNaN(resumed.getTime())) return fullWindow;
    return resumed > fullWindow ? resumed : fullWindow;
}
