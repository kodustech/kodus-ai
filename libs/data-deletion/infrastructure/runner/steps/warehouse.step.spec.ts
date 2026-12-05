import { WarehouseStep } from './warehouse.step';

const context = () =>
    ({
        deletionId: 'del-1',
        organizationId: 'org-1',
        state: undefined,
        steps: {},
        report: {} as Record<string, unknown>,
        checkpoint: jest.fn().mockResolvedValue(true),
    }) as any;

describe('WarehouseStep', () => {
    it('finishes without deleting when this install has no warehouse', async () => {
        const step = new WarehouseStep({ get: async () => null });
        const ctx = context();

        await expect(step.run(ctx)).resolves.toEqual({ status: 'done' });
        expect(ctx.report.warehouse).toEqual({ status: 'not_configured' });
    });

    it('skips a warehouse table that does not exist yet', async () => {
        const query = jest.fn(async (sql: string) =>
            sql.includes('to_regclass') ? [{ present: false }] : [[], 0],
        );
        const step = new WarehouseStep({
            get: async () => ({ query, schema: 'analytics' }),
        });
        const ctx = context();

        await expect(step.run(ctx)).resolves.toMatchObject({ status: 'done' });
        expect(
            query.mock.calls.filter(([sql]) => sql.startsWith('DELETE')),
        ).toEqual([]);
        expect(ctx.report.warehouse).toEqual({});
    });

    it('fails when the warehouse connection cannot be resolved, so the runner retries', async () => {
        const step = new WarehouseStep({
            get: async () => {
                throw new Error('warehouse not configured on this worker');
            },
        });

        await expect(step.run(context())).rejects.toThrow(
            'warehouse not configured on this worker',
        );
    });
});
