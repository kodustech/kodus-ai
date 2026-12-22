jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

import { WEBHOOK_EVENTS_CAP } from '../checks/git.checks';
import { RECENT_DAYS } from '../doctor.types';
import {
    DELIVERED_EVENTS_SQL,
    deliveredEventsParams,
    toDeliveredEvents,
} from '../self-hosted-doctor.service';

describe('deliveredEvents query helpers', () => {
    it('requests one row past WEBHOOK_EVENTS_CAP to detect truncation', () => {
        expect(DELIVERED_EVENTS_SQL).toContain('LIMIT $3');
        expect(deliveredEventsParams({ platform: 'GITHUB' })).toEqual([
            'GITHUB',
            RECENT_DAYS,
            WEBHOOK_EVENTS_CAP + 1,
        ]);
    });

    it('marks exactly WEBHOOK_EVENTS_CAP rows as not truncated', () => {
        const result = toDeliveredEvents({
            count: WEBHOOK_EVENTS_CAP,
            repos: [101, '999'],
        });
        expect(result).toEqual({
            platformEvents: WEBHOOK_EVENTS_CAP,
            repositoryIds: new Set(['101', '999']),
            truncated: false,
        });
    });

    it('marks WEBHOOK_EVENTS_CAP + 1 rows as truncated and caps platformEvents', () => {
        const result = toDeliveredEvents({
            count: WEBHOOK_EVENTS_CAP + 1,
            repos: ['101', '999'],
        });
        expect(result).toEqual({
            platformEvents: WEBHOOK_EVENTS_CAP,
            repositoryIds: new Set(['101', '999']),
            truncated: true,
        });
    });

    it('defaults an empty row to zero untruncated events', () => {
        expect(toDeliveredEvents(undefined)).toEqual({
            platformEvents: 0,
            repositoryIds: new Set(),
            truncated: false,
        });
    });
});
