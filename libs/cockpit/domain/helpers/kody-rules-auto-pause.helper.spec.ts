import {
    IKodyRule,
    KodyRulesOrigin,
    KodyRulesScope,
    KodyRulesStatus,
    KodyRulesType,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

import { KodyRuleUsageRow } from '../types';
import {
    AUTO_PAUSE_WINDOW_DAYS,
    autoPauseWindowStart,
    decideAutoPause,
} from './kody-rules-auto-pause.helper';

const usage = (over: Partial<KodyRuleUsageRow> = {}): KodyRuleUsageRow => ({
    ruleId: 'r1',
    triggers: 10,
    implemented: 5,
    rate: 0.5,
    thumbsUp: 0,
    thumbsDown: 0,
    lastTriggeredAt: null,
    ...over,
});

const IGNORED = usage({ triggers: 14, implemented: 2, rate: 0.14 });
const NOISY = usage({
    triggers: 20,
    implemented: 10,
    rate: 0.5,
    thumbsDown: 5,
});
// Both signals: the classifier reports `noisy`, which still pauses.
const NOISY_AND_IGNORED = usage({
    triggers: 20,
    implemented: 1,
    rate: 0.05,
    thumbsDown: 5,
});

const active = { status: KodyRulesStatus.ACTIVE };
const handWritten = {
    status: KodyRulesStatus.ACTIVE,
    origin: KodyRulesOrigin.MANUAL,
};

const now = new Date('2026-12-04T06:00:00Z');
const daysAgo = (days: number) =>
    new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

describe('decideAutoPause', () => {
    it.each([
        ['ignored', IGNORED, 'ignored'],
        ['noisy', NOISY, 'noisy'],
        ['noisy and ignored', NOISY_AND_IGNORED, 'noisy'],
    ])('pauses a rule that is %s', (_label, row, state) => {
        expect(
            decideAutoPause({
                rule: active,
                usage: row,
                settingOn: true,
                centralized: false,
                now,
            }),
        ).toEqual({ action: 'pause', state });
    });

    it.each([
        ['healthy', usage()],
        ['low on data', usage({ triggers: 3, implemented: 0, rate: 0 })],
        ['stale', undefined],
    ])('leaves a %s hand-written rule alone', (_label, row) => {
        expect(
            decideAutoPause({
                rule: handWritten,
                usage: row,
                settingOn: true,
                centralized: false,
                now,
            }),
        ).toEqual({ action: 'skip', reason: 'origin_excluded' });
    });

    it('does nothing with the setting off', () => {
        expect(
            decideAutoPause({
                rule: active,
                usage: IGNORED,
                settingOn: false,
                centralized: false,
                now,
            }),
        ).toEqual({ action: 'skip', reason: 'setting_off' });
    });

    it('never touches a rule kept in a config repository', () => {
        expect(
            decideAutoPause({
                rule: active,
                usage: IGNORED,
                settingOn: true,
                centralized: true,
                now,
            }),
        ).toEqual({ action: 'skip', reason: 'centralized_config' });
    });

    it.each([
        KodyRulesStatus.PAUSED,
        KodyRulesStatus.PENDING,
        KodyRulesStatus.DELETED,
    ])('only acts on active rules (%s is skipped)', (status) => {
        expect(
            decideAutoPause({
                rule: { status },
                usage: IGNORED,
                settingOn: true,
                centralized: false,
                now,
            }),
        ).toEqual({ action: 'skip', reason: 'not_active' });
    });
});

describe('decideAutoPause — unused', () => {
    // Learned by Kody 60 days ago, tracked for 40, sent to a review yesterday,
    // never flagged anything.
    const unused = (over: Partial<IKodyRule> = {}) => ({
        status: KodyRulesStatus.ACTIVE,
        type: KodyRulesType.STANDARD,
        origin: KodyRulesOrigin.PAST_REVIEWS,
        createdAt: daysAgo(60),
        activityTrackedSince: daysAgo(40),
        lastEvaluatedAt: daysAgo(1),
        lastFiredAt: null,
        ...over,
    });
    const decide = (
        rule: Partial<IKodyRule>,
        usageRow?: KodyRuleUsageRow,
        settingOn = true,
    ) =>
        decideAutoPause({
            rule: rule as IKodyRule,
            usage: usageRow,
            settingOn,
            centralized: false,
            now,
        });

    it('pauses a learned rule that reviews kept sending and that flagged nothing for 30 days', () => {
        expect(decide(unused())).toEqual({
            action: 'pause',
            state: 'unused',
            silentSince: daysAgo(40),
        });
    });

    it.each([
        [
            'from onboarding analysis',
            { origin: KodyRulesOrigin.ONBOARDING_REPO_ANALYSIS },
        ],
        ['with pull-request scope', { scope: KodyRulesScope.PULL_REQUEST }],
    ])('pauses a rule %s the same way', (_label, over) => {
        expect(decide(unused(over))).toEqual(
            expect.objectContaining({ action: 'pause', state: 'unused' }),
        );
    });

    it('counts the silence from the last finding when it is older than 30 days', () => {
        expect(decide(unused({ lastFiredAt: daysAgo(32) }))).toEqual({
            action: 'pause',
            state: 'unused',
            silentSince: daysAgo(32),
        });
    });

    // The stamp is written at most once a day, so a finding up to a day after
    // it may never have been written.
    it('treats a finding stamped less than a day before the window as recent', () => {
        expect(decide(unused({ lastFiredAt: daysAgo(30.5) }))).toEqual({
            action: 'skip',
            reason: 'fired_recently',
        });
    });

    it('lets ignored and noisy win over unused', () => {
        expect(decide(unused(), IGNORED)).toEqual({
            action: 'pause',
            state: 'ignored',
        });
    });

    it.each<[string, Partial<IKodyRule>, string]>([
        ['a memory', { type: KodyRulesType.MEMORY }, 'memory'],
        [
            'a hand-written rule',
            { origin: KodyRulesOrigin.MANUAL },
            'origin_excluded',
        ],
        [
            'a library rule',
            { origin: KodyRulesOrigin.LIBRARY },
            'origin_excluded',
        ],
        ['a rule with no origin', { origin: undefined }, 'origin_excluded'],
        [
            'a rule never sent to a model',
            { activityTrackedSince: null, lastEvaluatedAt: null },
            'not_evaluated',
        ],
        [
            'a rule created 10 days ago',
            { createdAt: daysAgo(10), activityTrackedSince: daysAgo(10) },
            'too_new',
        ],
        ['a rule resumed 10 days ago', { resumedAt: daysAgo(10) }, 'too_new'],
        [
            'a rule created 40 days ago, tracked for only 10',
            { createdAt: daysAgo(40), activityTrackedSince: daysAgo(10) },
            'too_new',
        ],
        [
            'a rule last sent 31 days ago',
            { lastEvaluatedAt: daysAgo(31) },
            'not_evaluated',
        ],
        [
            'a rule that flagged something 29 days ago',
            { lastFiredAt: daysAgo(29) },
            'fired_recently',
        ],
    ])('leaves %s alone', (_label, over, reason) => {
        expect(decide(unused(over))).toEqual({ action: 'skip', reason });
    });

    it('treats a trigger the warehouse counted in the window as a finding', () => {
        expect(decide(unused(), usage())).toEqual({
            action: 'skip',
            reason: 'fired_recently',
        });
    });

    it('counts from the tracking start when the rule has no creation date', () => {
        expect(decide(unused({ createdAt: undefined }))).toEqual({
            action: 'pause',
            state: 'unused',
            silentSince: daysAgo(40),
        });
    });

    it('reads the dates as stored in Mongo (strings)', () => {
        const asStored = unused({
            createdAt: daysAgo(60).toISOString() as unknown as Date,
            activityTrackedSince: daysAgo(40).toISOString() as unknown as Date,
            lastEvaluatedAt: daysAgo(1).toISOString() as unknown as Date,
        });
        expect(decide(asStored)).toEqual({
            action: 'pause',
            state: 'unused',
            silentSince: daysAgo(40),
        });
    });

    it('does nothing with the setting off', () => {
        expect(decide(unused(), undefined, false)).toEqual({
            action: 'skip',
            reason: 'setting_off',
        });
    });
});

describe('autoPauseWindowStart', () => {
    const now = new Date('2026-10-20T06:00:00Z');
    const fullWindow = new Date(
        now.getTime() - AUTO_PAUSE_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    );

    it('looks back the full window for a rule never resumed', () => {
        expect(autoPauseWindowStart(now, undefined)).toEqual(fullWindow);
        expect(autoPauseWindowStart(now, null)).toEqual(fullWindow);
    });

    it('starts at the resume when it falls inside the window', () => {
        const resumedAt = new Date('2026-10-15T12:00:00Z');
        expect(autoPauseWindowStart(now, resumedAt)).toEqual(resumedAt);
    });

    it('ignores a resume older than the window', () => {
        expect(
            autoPauseWindowStart(now, new Date('2026-01-01T00:00:00Z')),
        ).toEqual(fullWindow);
    });

    it('accepts the resume as stored in Mongo (string)', () => {
        expect(
            autoPauseWindowStart(
                now,
                '2026-10-15T12:00:00.000Z' as unknown as Date,
            ),
        ).toEqual(new Date('2026-10-15T12:00:00Z'));
    });
});
