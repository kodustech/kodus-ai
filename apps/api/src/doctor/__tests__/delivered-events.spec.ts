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

const EXPECTED_DELIVERED_EVENTS_SQL = `SELECT COUNT(*)::int AS count,
                COALESCE(ARRAY_REMOVE(ARRAY_AGG(DISTINCT repo), NULL), ARRAY[]::text[]) AS repos
           FROM (SELECT COALESCE(payload->'repository'->>'id',
                                 payload->'project'->>'id',
                                 payload->'resource'->'repository'->>'id',
                                 payload->'repository'->>'uuid') AS repo
                   FROM kodus_workflow.workflow_jobs
                  WHERE "workflowType" = 'WEBHOOK_PROCESSING'
                    AND "updatedAt" > now() - make_interval(days => $2)
                    AND "createdAt" > now() - make_interval(days => $2)
                    AND metadata->>'platformType' = $1
                  ORDER BY "updatedAt" DESC
                  LIMIT $3) recent`;

describe('deliveredEvents query helpers', () => {
    it('uses the expected bounded query and requests one row past WEBHOOK_EVENTS_CAP', () => {
        expect(DELIVERED_EVENTS_SQL).toBe(EXPECTED_DELIVERED_EVENTS_SQL);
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

    it('accepts a valid zero-event row with an empty repos array', () => {
        expect(toDeliveredEvents({ count: 0, repos: [] })).toEqual({
            platformEvents: 0,
            repositoryIds: new Set(),
            truncated: false,
        });
    });

    it.each([
        ['missing row', undefined],
        ['non-numeric count', { count: '0', repos: [] }],
        ['negative count', { count: -1, repos: [] }],
        ['non-integer count', { count: 1.5, repos: [] }],
        ['null repos', { count: 0, repos: null }],
        ['non-array repos', { count: 1, repos: '101' }],
        ['null entry in repos', { count: 1, repos: [null] }],
        ['object entry in repos', { count: 1, repos: [{}] }],
    ])('rejects %s so callers treat evidence as unreadable', (_label, row) => {
        expect(() => toDeliveredEvents(row)).toThrow(
            'Malformed deliveredEvents query result',
        );
    });
});
