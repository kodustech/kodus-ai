import { ServiceUnavailableException } from '@nestjs/common';

import { RuntimeStep } from './runtime.step';

const ctx = () =>
    ({
        deletionId: 'del-1',
        organizationId: 'org-1',
        steps: {},
        report: {},
        checkpoint: jest.fn().mockResolvedValue(true),
    }) as any;

function make(opts: {
    purge?: { execute: jest.Mock };
    left?: Record<string, number>;
}) {
    const dataSource = {
        query: jest.fn(async (sql: string, _params: unknown[]) => {
            const table = /FROM ([\w."]+) WHERE/.exec(sql)?.[1];
            return [{ n: opts.left?.[table] ?? 0 }];
        }),
    };
    return {
        step: new RuntimeStep(dataSource as any, opts.purge as any),
        dataSource,
    };
}

describe('RuntimeStep', () => {
    it("purges the organization's Kody Runtime data and reports what went", async () => {
        const purge = {
            execute: jest.fn().mockResolvedValue({
                organizationId: 'org-1',
                requestedAt: '2026-12-15T10:00:00.000Z',
                secretsDeleted: 2,
                productRows: 7,
            }),
        };
        const { step } = make({ purge });
        const context = ctx();

        await expect(step.run(context)).resolves.toEqual({ status: 'done' });

        expect(purge.execute).toHaveBeenCalledWith({
            organizationId: 'org-1',
            reason: 'organization_deleted',
        });
        expect(context.report.runtime).toEqual({
            secretsDeleted: 2,
            productRows: 7,
        });
    });

    it('fails, to be retried, while a secret is still in the secret store', async () => {
        const purge = {
            execute: jest
                .fn()
                .mockRejectedValue(
                    new ServiceUnavailableException(
                        '1 secret(s) could not be deleted',
                    ),
                ),
        };
        const { step } = make({ purge });

        await expect(step.run(ctx())).rejects.toBeInstanceOf(
            ServiceUnavailableException,
        );
    });

    it('has nothing to do where the Runtime is off and the organization has no Runtime data', async () => {
        const { step } = make({});
        const context = ctx();

        await expect(step.run(context)).resolves.toEqual({ status: 'done' });
        expect(context.report.runtime).toEqual({ skipped: 'runtime_off' });
    });

    it('refuses to finish where the Runtime is off but the organization has Runtime data', async () => {
        const { step } = make({ left: { runtime_secrets: 1 } });

        await expect(step.run(ctx())).rejects.toThrow(/runtime_secrets/);
    });

    it('counts what the organization still has in the Runtime tables', async () => {
        const { step, dataSource } = make({
            left: { runtime_environments: 2, runtime_secrets: 1 },
        });

        await expect(step.countRemaining('org-1')).resolves.toEqual({
            runtime_environments: 2,
            runtime_secrets: 1,
        });
        for (const [, params] of dataSource.query.mock.calls) {
            expect(params).toEqual(['org-1']);
        }
    });
});
