import { publicHealth, publicRunsHealth } from './cockpit-health.service';

const run = (error: string | null) => ({
    id: '1',
    source: 'pull_requests',
    mode: 'incremental',
    status: error ? 'failed' : 'ok',
    startedAt: new Date(0),
    finishedAt: new Date(0),
    scanned: 3,
    prsUpserted: 2,
    suggestionsInserted: 1,
    commitsInserted: 1,
    errorsQuarantined: 0,
    mongoMs: 10,
    writeMs: 5,
    error,
});

describe('cockpit health, as answered without a session', () => {
    it('says whether the warehouse answers, without the schema or the error text', () => {
        const answer = publicHealth({
            status: 'degraded',
            analyticsPostgres: {
                reachable: false,
                schema: 'analytics_tenant',
                error: 'password authentication failed for user "kodus" at 10.0.0.5',
            },
        });

        expect(answer).toEqual({
            status: 'degraded',
            analyticsPostgres: { reachable: false },
        });
        expect(JSON.stringify(answer)).not.toMatch(/analytics_tenant|password/);
    });

    it('says that a run failed, without why', () => {
        const answer = publicRunsHealth({
            last: run('relation "analytics"."x" does not exist'),
            lastOk: run(null),
            lagHours: 2,
            failedLast24h: 1,
            quarantinedLast24h: 0,
        });

        expect(answer.last).toMatchObject({ status: 'failed', failed: true });
        expect(answer.lastOk).toMatchObject({ status: 'ok', failed: false });
        expect(answer).toMatchObject({ lagHours: 2, failedLast24h: 1 });
        expect(JSON.stringify(answer)).not.toMatch(/relation|"error"/);
    });

    it('keeps a missing run missing', () => {
        expect(
            publicRunsHealth({
                last: null,
                lastOk: null,
                lagHours: null,
                failedLast24h: 0,
                quarantinedLast24h: 0,
            }),
        ).toMatchObject({ last: null, lastOk: null });
    });
});
