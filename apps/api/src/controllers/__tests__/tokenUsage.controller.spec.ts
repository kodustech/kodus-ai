import { TokenUsageController } from '../tokenUsage.controller';

it.each(['true', 'false'] as const)(
    'scopes review and developer pricing to the organization (BYOK %s)',
    async (byok) => {
        const getUsageByReview = jest.fn().mockResolvedValue([]);
        const execute = jest.fn().mockResolvedValue([]);
        const getLegacyRoutes = jest
            .fn()
            .mockResolvedValue({ gatewayIds: ['org-key'] });
        const controller = new TokenUsageController(
            { getUsageByReview } as any,
            { user: { organization: { uuid: 'org' } } } as any,
            { execute } as any,
            {} as any,
            {} as any,
            {} as any,
            { getLegacyRoutes } as any,
            {} as any,
        );
        const dto = {
            startDate: '2026-10-01',
            endDate: '2026-10-31',
            byok,
            gatewayIds: ['untrusted'],
        };
        await controller.getUsageByReview(dto);
        await controller.getUsageByDeveloper(dto);
        await controller.getDailyByDeveloper(dto);
        const query = {
            organizationId: 'org',
            start: new Date('2026-10-01'),
            end: new Date('2026-10-31T23:59:59.999Z'),
            timezone: 'UTC',
            byok: byok === 'true',
            ...(byok === 'true' && { gatewayIds: ['org-key'] }),
        };
        expect(getLegacyRoutes.mock.calls).toEqual(
            byok === 'true'
                ? Array(3).fill([{ organizationId: 'org', teamId: '' }])
                : [],
        );
        expect(getUsageByReview.mock.calls).toEqual([[query]]);
        expect(execute.mock.calls).toEqual([
            [query, false],
            [query, true],
        ]);
    },
);
