import {
    IKodyRuleAutoPause,
    KodyRulesOrigin,
} from '../interfaces/kodyRules.interface';
import { autoPauseRecord } from './auto-pause-record';

const pausedAt = new Date('2026-12-01T06:00:00Z');

const autoPause: IKodyRuleAutoPause = {
    state: 'unused',
    pausedAt,
    windowStart: new Date('2026-10-20T06:00:00Z'),
    windowEnd: pausedAt,
    triggers: 0,
    implemented: 0,
    rate: 0,
    thumbsUp: 0,
    thumbsDown: 0,
    lastEvaluatedAt: new Date('2026-11-30T06:00:00Z'),
    lastFiredAt: null,
    digestedAt: new Date('2026-12-02T06:00:00Z'),
};

const rule = {
    uuid: 'rule-1',
    title: 'Use the logger',
    repositoryId: 'repo-1',
    directoryId: 'dir-1',
    origin: KodyRulesOrigin.PAST_REVIEWS,
};

describe('autoPauseRecord', () => {
    it('is the open history record of the pause, without the digest stamp', () => {
        expect(autoPauseRecord('org-1', rule, autoPause)).toEqual({
            organizationId: 'org-1',
            ruleId: 'rule-1',
            ruleTitle: 'Use the logger',
            repositoryId: 'repo-1',
            directoryId: 'dir-1',
            origin: KodyRulesOrigin.PAST_REVIEWS,
            state: 'unused',
            pausedAt,
            windowStart: new Date('2026-10-20T06:00:00Z'),
            windowEnd: pausedAt,
            triggers: 0,
            implemented: 0,
            rate: 0,
            thumbsUp: 0,
            thumbsDown: 0,
            lastEvaluatedAt: new Date('2026-11-30T06:00:00Z'),
            lastFiredAt: null,
            resumedAt: null,
            resumedBy: null,
        });
    });

    it('records a global rule as global and a rule with no directory or origin as null', () => {
        expect(
            autoPauseRecord(
                'org-1',
                {
                    uuid: 'rule-1',
                    title: 'Use the logger',
                    repositoryId: '',
                    directoryId: undefined,
                    origin: undefined,
                },
                autoPause,
            ),
        ).toEqual(
            expect.objectContaining({
                repositoryId: 'global',
                directoryId: null,
                origin: null,
            }),
        );
    });

    it('keeps only the fields the history has, whatever else the stored pause carries', () => {
        const stored = { ...autoPause, _id: 'subdoc-id', note: 'stray' };
        const { lastEvaluatedAt: _e, lastFiredAt: _f, ...ignored } = autoPause;

        const record = autoPauseRecord('org-1', rule, stored);
        const recordOfIgnored = autoPauseRecord('org-1', rule, {
            ...ignored,
            state: 'ignored',
        });

        expect(record).not.toHaveProperty('_id');
        expect(record).not.toHaveProperty('note');
        expect(record).not.toHaveProperty('digestedAt');
        // An ignored/noisy pause carries no activity stamps.
        expect(recordOfIgnored).not.toHaveProperty('lastEvaluatedAt');
        expect(recordOfIgnored).not.toHaveProperty('lastFiredAt');
    });
});
