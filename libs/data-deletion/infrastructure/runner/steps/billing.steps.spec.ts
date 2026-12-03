import { OrganizationDeletionStatus } from '@libs/data-deletion/domain/enums/organization-deletion-status.enum';

import {
    BillingCloseStep,
    BillingPurgeStep,
    FreezeStep,
} from './billing.steps';

const context = (overrides: Record<string, unknown> = {}) =>
    ({
        deletionId: 'del-1',
        organizationId: 'org-1',
        deletion: { status: OrganizationDeletionStatus.PENDING },
        steps: {},
        report: {},
        state: undefined,
        checkpoint: jest.fn().mockResolvedValue(true),
        ...overrides,
    }) as any;

describe('FreezeStep', () => {
    it('has nothing to do once the organization is fenced', async () => {
        const fence = { freezeAndFence: jest.fn() };
        await expect(
            new FreezeStep(fence as any).run(context()),
        ).resolves.toEqual({ status: 'done' });
        expect(fence.freezeAndFence).not.toHaveBeenCalled();
    });

    it('rolls a requested deletion forward: freezes billing, then fences', async () => {
        const fence = {
            freezeAndFence: jest
                .fn()
                .mockResolvedValue(OrganizationDeletionStatus.PENDING),
        };
        const ctx = context({
            deletion: { status: OrganizationDeletionStatus.REQUESTED },
        });

        await expect(new FreezeStep(fence as any).run(ctx)).resolves.toEqual({
            status: 'done',
        });
        expect(fence.freezeAndFence).toHaveBeenCalledWith('del-1', 'org-1');
    });

    it('fails, to back off and reach an incident, while billing does not confirm', async () => {
        const fence = {
            freezeAndFence: jest
                .fn()
                .mockResolvedValue(OrganizationDeletionStatus.REQUESTED),
        };
        const ctx = context({
            deletion: { status: OrganizationDeletionStatus.REQUESTED },
        });

        await expect(new FreezeStep(fence as any).run(ctx)).rejects.toThrow(
            /freeze not confirmed/,
        );
    });
});

describe('BillingCloseStep', () => {
    it('is done only when billing confirms nothing in scope is still active', async () => {
        const result = {
            done: true,
            subscriptions: [
                { id: 'sub_1', scope: 'connection', status: 'canceled' },
            ],
            pendingTopUps: 0,
            refundedTopUps: 1,
        };
        const billing = { close: jest.fn().mockResolvedValue(result) };
        const ctx = context();

        await expect(
            new BillingCloseStep(billing as any).run(ctx),
        ).resolves.toEqual({
            status: 'done',
        });
        expect(billing.close).toHaveBeenCalledWith('org-1', 'del-1');
        expect(ctx.report.billing).toEqual(result);
    });

    it('waits while a subscription or a top-up is still open', async () => {
        const billing = {
            close: jest.fn().mockResolvedValue({
                done: false,
                subscriptions: [
                    { id: 'sub_1', scope: 'workspace', status: 'active' },
                ],
                pendingTopUps: 1,
                refundedTopUps: 0,
            }),
        };

        const outcome = await new BillingCloseStep(billing as any).run(
            context(),
        );

        expect(outcome).toMatchObject({ status: 'wait' });
    });
});

describe('BillingPurgeStep', () => {
    const closedAt = new Date('2026-12-01T00:00:00Z');

    it("waits out Stripe's automatic retry window after billing closed", async () => {
        const billing = { purge: jest.fn() };
        const now = new Date('2026-12-03T00:00:00Z');
        const outcome = await new BillingPurgeStep(
            billing as any,
            () => now,
        ).run(
            context({
                steps: {
                    billing_close: {
                        status: 'done',
                        finishedAt: closedAt.toISOString(),
                    },
                },
            }),
        );

        expect(outcome).toEqual({
            status: 'wait',
            until: new Date('2026-12-04T00:00:00Z'),
            reason: expect.stringMatching(/Stripe/),
        });
        expect(billing.purge).not.toHaveBeenCalled();
    });

    it('purges once the window has passed', async () => {
        const billing = { purge: jest.fn().mockResolvedValue(undefined) };
        const now = new Date('2026-12-04T00:00:01Z');
        await expect(
            new BillingPurgeStep(billing as any, () => now).run(
                context({
                    steps: {
                        billing_close: {
                            status: 'done',
                            finishedAt: closedAt.toISOString(),
                        },
                    },
                }),
            ),
        ).resolves.toEqual({ status: 'done' });
        expect(billing.purge).toHaveBeenCalledWith('org-1', 'del-1');
    });
});
