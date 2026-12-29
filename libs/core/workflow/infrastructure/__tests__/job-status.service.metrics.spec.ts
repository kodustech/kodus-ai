import { JobStatusService } from '../job-status.service';

describe('JobStatusService.getMetrics', () => {
    it("filters every count by the organization it is given", async () => {
        const query = jest.fn().mockResolvedValue([{ count: '2' }]);
        const service = new JobStatusService(
            {} as any,
            { query } as any,
            {} as any,
            {} as any,
        );

        await service.getMetrics('org-1');

        expect(query).toHaveBeenCalledTimes(6);
        for (const [sql, params] of query.mock.calls) {
            expect(sql).toContain('"organizationId" = $1');
            expect(params[0]).toBe('org-1');
        }
    });
});
