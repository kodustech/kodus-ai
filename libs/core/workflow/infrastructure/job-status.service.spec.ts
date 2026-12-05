import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';

import { JobStatusService } from './job-status.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

type JobRow = {
    status: JobStatus;
    organizationId: string | null;
    startedAt?: Date | null;
    completedAt?: Date | null;
};

describe('JobStatusService.getMetrics', () => {
    const buildService = (queryImpl: jest.Mock) =>
        new JobStatusService(
            {} as any,
            { query: queryImpl } as any,
            {} as any,
            {} as any,
        );

    const createMultiTenantQueryMock = (rows: JobRow[], todayStart: Date) =>
        jest.fn(async (sql: string, params?: unknown[]) => {
            expect(sql).toContain('kodus_workflow.workflow_jobs');
            expect(sql).not.toMatch(/(?<!kodus_)workflow\.workflow_jobs/);

            if (sql.includes('GROUP BY status')) {
                expect(sql).toContain('WHERE "organizationId" = $1');
                expect(params).toHaveLength(1);
                const [orgId] = params as [string];
                const counts = new Map<string, number>();
                for (const row of rows) {
                    if (row.organizationId === orgId) {
                        counts.set(
                            row.status,
                            (counts.get(row.status) ?? 0) + 1,
                        );
                    }
                }
                return Array.from(counts.entries()).map(([status, count]) => ({
                    status,
                    count: String(count),
                }));
            }

            expect(sql).toContain('"organizationId" = $2');
            expect(params).toHaveLength(2);
            const [status, orgId] = params as [JobStatus, string];

            const scoped = rows.filter(
                (row) => row.organizationId === orgId && row.status === status,
            );

            if (sql.includes('AVG(EXTRACT(EPOCH')) {
                const durations = scoped
                    .filter(
                        (row) =>
                            row.completedAt != null &&
                            row.startedAt != null &&
                            row.completedAt >= todayStart,
                    )
                    .map(
                        (row) =>
                            row.completedAt!.getTime() -
                            row.startedAt!.getTime(),
                    );
                const avg =
                    durations.length > 0
                        ? durations.reduce((sum, ms) => sum + ms, 0) /
                          durations.length
                        : null;
                return [{ avg_ms: avg === null ? null : String(avg) }];
            }

            if (sql.includes('"completedAt" >= CURRENT_DATE')) {
                const count = scoped.filter(
                    (row) =>
                        row.completedAt != null &&
                        row.completedAt >= todayStart,
                ).length;
                return [{ count: String(count) }];
            }

            return [{ count: String(scoped.length) }];
        });

    it('rejects empty, whitespace-only, or missing organizationId without querying the database', async () => {
        const query = jest.fn();
        const service = buildService(query);

        await expect(service.getMetrics('')).rejects.toThrow(
            'organizationId is required',
        );
        await expect(service.getMetrics('   ')).rejects.toThrow(
            'organizationId is required',
        );
        await expect(
            service.getMetrics(undefined as unknown as string),
        ).rejects.toThrow('organizationId is required');
        expect(query).not.toHaveBeenCalled();
    });

    it('isolates metrics strictly to the requested organization across multiple tenants and unassigned jobs', async () => {
        const todayStart = new Date('2026-11-29T00:00:00.000Z');
        const yesterday = new Date('2026-11-28T23:00:00.000Z');
        const t0 = new Date('2026-11-29T01:00:00.000Z');
        const t1 = new Date('2026-11-29T01:00:02.000Z');
        const t2 = new Date('2026-11-29T01:00:06.000Z');

        const rows: JobRow[] = [
            // org-a: 1 pending, 1 processing, 2 completed today (2s and 6s -> avg 4000ms),
            // 1 completed yesterday, 1 failed today
            { status: JobStatus.PENDING, organizationId: 'org-a' },
            { status: JobStatus.PROCESSING, organizationId: 'org-a' },
            {
                status: JobStatus.COMPLETED,
                organizationId: 'org-a',
                startedAt: t0,
                completedAt: t1,
            },
            {
                status: JobStatus.COMPLETED,
                organizationId: 'org-a',
                startedAt: t0,
                completedAt: t2,
            },
            {
                status: JobStatus.COMPLETED,
                organizationId: 'org-a',
                startedAt: yesterday,
                completedAt: yesterday,
            },
            {
                status: JobStatus.FAILED,
                organizationId: 'org-a',
                startedAt: t0,
                completedAt: t1,
            },
            // org-b: 5 pending, 2 failed today, 0 completed
            { status: JobStatus.PENDING, organizationId: 'org-b' },
            { status: JobStatus.PENDING, organizationId: 'org-b' },
            { status: JobStatus.PENDING, organizationId: 'org-b' },
            { status: JobStatus.PENDING, organizationId: 'org-b' },
            { status: JobStatus.PENDING, organizationId: 'org-b' },
            {
                status: JobStatus.FAILED,
                organizationId: 'org-b',
                startedAt: t0,
                completedAt: t1,
            },
            {
                status: JobStatus.FAILED,
                organizationId: 'org-b',
                startedAt: t0,
                completedAt: t2,
            },
            // system/unassigned row with null organizationId must never leak
            { status: JobStatus.PENDING, organizationId: null },
            {
                status: JobStatus.COMPLETED,
                organizationId: null,
                startedAt: t0,
                completedAt: t2,
            },
        ];

        const query = createMultiTenantQueryMock(rows, todayStart);
        const service = buildService(query);

        const orgAMetrics = await service.getMetrics('org-a');
        expect(orgAMetrics).toEqual({
            queueSize: 1,
            processingCount: 1,
            completedToday: 2,
            failedToday: 1,
            averageProcessingTime: 4000,
            successRate: (2 / 3) * 100,
            byStatus: {
                [JobStatus.PENDING]: 1,
                [JobStatus.PROCESSING]: 1,
                [JobStatus.COMPLETED]: 3,
                [JobStatus.FAILED]: 1,
            },
        });

        const orgBMetrics = await service.getMetrics('org-b');
        expect(orgBMetrics).toEqual({
            queueSize: 5,
            processingCount: 0,
            completedToday: 0,
            failedToday: 2,
            averageProcessingTime: 0,
            successRate: 0,
            byStatus: {
                [JobStatus.PENDING]: 5,
                [JobStatus.FAILED]: 2,
            },
        });

        const emptyOrgMetrics = await service.getMetrics('org-empty');
        expect(emptyOrgMetrics).toEqual({
            queueSize: 0,
            processingCount: 0,
            completedToday: 0,
            failedToday: 0,
            averageProcessingTime: 0,
            successRate: 100,
            byStatus: {},
        });
    });

    it('trims organizationId and passes exact SQL predicates and bind parameters on every query', async () => {
        const query = jest
            .fn()
            .mockResolvedValueOnce([{ count: '3' }])
            .mockResolvedValueOnce([{ count: '2' }])
            .mockResolvedValueOnce([{ count: '4' }])
            .mockResolvedValueOnce([{ count: '1' }])
            .mockResolvedValueOnce([{ avg_ms: '1250.5' }])
            .mockResolvedValueOnce([
                { status: JobStatus.PENDING, count: '3' },
                { status: JobStatus.COMPLETED, count: '4' },
            ]);
        const service = buildService(query);

        const result = await service.getMetrics('  org-trimmed  ');

        expect(result).toEqual({
            queueSize: 3,
            processingCount: 2,
            completedToday: 4,
            failedToday: 1,
            averageProcessingTime: 1250.5,
            successRate: 80,
            byStatus: {
                [JobStatus.PENDING]: 3,
                [JobStatus.COMPLETED]: 4,
            },
        });

        expect(query).toHaveBeenCalledTimes(6);

        const [
            pendingCall,
            processingCall,
            completedTodayCall,
            failedTodayCall,
            avgCall,
            byStatusCall,
        ] = query.mock.calls;

        expect(pendingCall[0]).toContain('FROM kodus_workflow.workflow_jobs');
        expect(pendingCall[0]).toContain(
            'WHERE status = $1 AND "organizationId" = $2',
        );
        expect(pendingCall[1]).toEqual([JobStatus.PENDING, 'org-trimmed']);

        expect(processingCall[0]).toContain(
            'FROM kodus_workflow.workflow_jobs',
        );
        expect(processingCall[0]).toContain(
            'WHERE status = $1 AND "organizationId" = $2',
        );
        expect(processingCall[1]).toEqual([
            JobStatus.PROCESSING,
            'org-trimmed',
        ]);

        expect(completedTodayCall[0]).toContain(
            'FROM kodus_workflow.workflow_jobs',
        );
        expect(completedTodayCall[0]).toContain(
            'WHERE status = $1 AND "completedAt" >= CURRENT_DATE AND "organizationId" = $2',
        );
        expect(completedTodayCall[1]).toEqual([
            JobStatus.COMPLETED,
            'org-trimmed',
        ]);

        expect(failedTodayCall[0]).toContain(
            'FROM kodus_workflow.workflow_jobs',
        );
        expect(failedTodayCall[0]).toContain(
            'WHERE status = $1 AND "completedAt" >= CURRENT_DATE AND "organizationId" = $2',
        );
        expect(failedTodayCall[1]).toEqual([JobStatus.FAILED, 'org-trimmed']);

        expect(avgCall[0]).toContain('FROM kodus_workflow.workflow_jobs');
        expect(avgCall[0]).toContain(
            'WHERE status = $1 AND "completedAt" IS NOT NULL AND "startedAt" IS NOT NULL',
        );
        expect(avgCall[0]).toContain(
            'AND "completedAt" >= CURRENT_DATE AND "organizationId" = $2',
        );
        expect(avgCall[1]).toEqual([JobStatus.COMPLETED, 'org-trimmed']);

        expect(byStatusCall[0]).toContain('FROM kodus_workflow.workflow_jobs');
        expect(byStatusCall[0]).toContain('WHERE "organizationId" = $1');
        expect(byStatusCall[0]).toContain('GROUP BY status');
        expect(byStatusCall[1]).toEqual(['org-trimmed']);
    });
});
