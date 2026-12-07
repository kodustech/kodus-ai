import {
    BindPrimaryConnectionResult,
    ReleaseConnectionResult,
} from '@libs/ee/license/interfaces/license.interface';
import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { ConnectionBillingService } from './connection-billing.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

const workspace = { organizationId: 'org-1', teamId: 'team-1' };
const DAY_MS = 24 * 60 * 60 * 1000;

const connection = (uuid: string, createdAt: string) => ({
    uuid,
    createdAt: new Date(createdAt),
});

const other = connection('gh-other', '2026-02-01');
const third = connection('gl-third', '2026-03-01');
const readded = connection('gh-readded', '2026-12-07');

type Reservation = {
    connectionId: string;
    remainingConnectionIds: string[];
    handTo?: string;
    reservedAt: string;
    expiresAt: string;
};

const make = (opts: {
    connections: Array<{ uuid: string; createdAt: Date }>;
    primaryConnectionId?: string | null;
    ownLicenceConnectionIds?: string[];
    reservation?: Reservation;
    read?: 'fail';
}) => {
    let primary = opts.primaryConnectionId ?? null;
    let live = opts.connections;
    const own = new Set(opts.ownLicenceConnectionIds ?? []);
    let stored: { uuid: string; configValue: Reservation } | null =
        opts.reservation
            ? { uuid: 'param-1', configValue: opts.reservation }
            : null;

    const integrationService = {
        find: jest.fn(async () => live),
    };
    const licenseService = {
        getConnectionLicenses: jest.fn(async () =>
            opts.read === 'fail'
                ? null
                : {
                      primaryConnectionId: primary,
                      ownLicenceConnectionIds: [...own],
                  },
        ),
        releaseConnection: jest.fn(
            async (_w, id: string): Promise<ReleaseConnectionResult> => {
                if (primary !== id) return 'not_held';
                primary = null;
                return 'released';
            },
        ),
        bindPrimaryConnection: jest.fn(
            async (_w, id: string): Promise<BindPrimaryConnectionResult> => {
                if (primary == null && !own.has(id)) primary = id;
                return {
                    ok: true,
                    licensed: true,
                    primaryConnectionId: primary,
                };
            },
        ),
    };
    const parametersService = {
        findByKey: jest.fn(async (key: ParametersKey) =>
            key === ParametersKey.GIT_CONNECTION_PLAN_RESERVATION
                ? stored
                : null,
        ),
        createOrUpdateConfig: jest.fn(
            async (_key: ParametersKey, value: Reservation) => {
                stored = { uuid: 'param-1', configValue: value };
                return true;
            },
        ),
        delete: jest.fn(async () => {
            stored = null;
        }),
    };
    const service = new ConnectionBillingService(
        integrationService as any,
        licenseService as any,
        parametersService as any,
    );
    return {
        service,
        licenseService,
        parametersService,
        primary: () => primary,
        reservation: () => stored?.configValue ?? null,
        setConnections: (next: typeof live) => {
            live = next;
        },
    };
};

const reserved = (over: Partial<Reservation> = {}): Reservation => ({
    connectionId: 'gh-paying',
    remainingConnectionIds: ['gh-other'],
    reservedAt: new Date(Date.now() - DAY_MS).toISOString(),
    expiresAt: new Date(Date.now() + 29 * DAY_MS).toISOString(),
    ...over,
});

describe('ConnectionBillingService.settleAfterRemoving', () => {
    it('keeps the plan for the next connection added by default: billing still names the removed one, so the others keep their own plan', async () => {
        const billing = make({
            connections: [other],
            primaryConnectionId: 'gh-paying',
        });

        const handover = await billing.service.settleAfterRemoving(
            workspace,
            'gh-paying',
        );

        expect(handover).toEqual({
            status: 'reserved',
            reservedConnectionId: 'gh-paying',
            expiresAt: billing.reservation()?.expiresAt,
        });
        expect(billing.primary()).toBe('gh-paying');
        expect(billing.licenseService.releaseConnection).not.toHaveBeenCalled();
        expect(
            billing.licenseService.bindPrimaryConnection,
        ).not.toHaveBeenCalled();
        const stored = billing.reservation();
        expect(stored).toMatchObject({
            connectionId: 'gh-paying',
            remainingConnectionIds: ['gh-other'],
        });
        expect(stored?.handTo).toBeUndefined();
        const days =
            (new Date(stored!.expiresAt).getTime() -
                new Date(stored!.reservedAt).getTime()) /
            DAY_MS;
        expect(days).toBe(30);
        expect(
            billing.parametersService.createOrUpdateConfig,
        ).toHaveBeenCalledWith(
            ParametersKey.GIT_CONNECTION_PLAN_RESERVATION,
            expect.any(Object),
            workspace,
        );
    });

    it("reserves the same way when 'next' is asked for", async () => {
        const billing = make({
            connections: [other, third],
            primaryConnectionId: 'gh-paying',
        });

        await expect(
            billing.service.settleAfterRemoving(workspace, 'gh-paying', 'next'),
        ).resolves.toMatchObject({ status: 'reserved' });
        expect(billing.primary()).toBe('gh-paying');
    });

    it('moves the plan to the remaining connection chosen, even when it is the only one left', async () => {
        const billing = make({
            connections: [other],
            primaryConnectionId: 'gh-paying',
        });

        await expect(
            billing.service.settleAfterRemoving(
                workspace,
                'gh-paying',
                'gh-other',
            ),
        ).resolves.toEqual({
            status: 'bound',
            primaryConnectionId: 'gh-other',
        });
        expect(billing.primary()).toBe('gh-other');
        expect(billing.reservation()).toBeNull();
    });

    it('moves the plan to the chosen connection rather than the oldest one', async () => {
        const billing = make({
            connections: [other, third],
            primaryConnectionId: 'gh-paying',
        });

        await billing.service.settleAfterRemoving(
            workspace,
            'gh-paying',
            'gl-third',
        );

        expect(billing.primary()).toBe('gl-third');
    });

    it('keeps the choice when billing cannot be read, for the next pass to complete', async () => {
        const billing = make({
            connections: [other],
            primaryConnectionId: 'gh-paying',
            read: 'fail',
        });

        await expect(
            billing.service.settleAfterRemoving(workspace, 'gh-paying'),
        ).resolves.toEqual({ status: 'failed' });
        expect(billing.reservation()).toMatchObject({
            connectionId: 'gh-paying',
        });
    });

    it('reserves nothing when the removed connection did not hold the plan', async () => {
        const billing = make({
            connections: [other, third],
            primaryConnectionId: 'gh-other',
        });

        await expect(
            billing.service.settleAfterRemoving(workspace, 'gh-paying'),
        ).resolves.toEqual({
            status: 'bound',
            primaryConnectionId: 'gh-other',
        });
        expect(
            billing.parametersService.createOrUpdateConfig,
        ).not.toHaveBeenCalled();
    });

    it('reserves nothing when no connection remains: the next one added takes the plan as today', async () => {
        const billing = make({
            connections: [],
            primaryConnectionId: 'gh-paying',
        });

        await expect(
            billing.service.settleAfterRemoving(workspace, 'gh-paying'),
        ).resolves.toEqual({ status: 'unbound' });
        expect(billing.primary()).toBeNull();
        expect(
            billing.parametersService.createOrUpdateConfig,
        ).not.toHaveBeenCalled();
    });

    it('stores nothing on self-hosted, where billing names no primary', async () => {
        const billing = make({ connections: [other] });

        await billing.service.settleAfterRemoving(workspace, 'gh-paying');

        expect(
            billing.parametersService.createOrUpdateConfig,
        ).not.toHaveBeenCalled();
    });
});

describe('ConnectionBillingService.ensurePrimary with a reserved plan', () => {
    it('holds the plan while no connection was added: the oldest is not bound, even before another is added', async () => {
        const billing = make({
            connections: [other],
            primaryConnectionId: 'gh-paying',
            reservation: reserved(),
        });

        await expect(
            billing.service.ensurePrimary(workspace, {
                beforeAddingConnection: true,
            }),
        ).resolves.toMatchObject({
            status: 'reserved',
            reservedConnectionId: 'gh-paying',
        });
        expect(billing.licenseService.releaseConnection).not.toHaveBeenCalled();
        expect(
            billing.licenseService.bindPrimaryConnection,
        ).not.toHaveBeenCalled();
    });

    it('hands the plan to the connection added after the reset', async () => {
        const billing = make({
            connections: [other, readded],
            primaryConnectionId: 'gh-paying',
            reservation: reserved(),
        });

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'bound', primaryConnectionId: 'gh-readded' },
        );
        expect(billing.primary()).toBe('gh-readded');
        expect(billing.reservation()).toBeNull();
    });

    it('falls back to the oldest connection once the reservation ran out', async () => {
        const billing = make({
            connections: [other, third],
            primaryConnectionId: 'gh-paying',
            reservation: reserved({
                remainingConnectionIds: ['gh-other', 'gl-third'],
                expiresAt: new Date(Date.now() - 1000).toISOString(),
            }),
        });

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'bound', primaryConnectionId: 'gh-other' },
        );
        expect(billing.reservation()).toBeNull();
    });

    it('frees the plan for a single remaining connection once the reservation ran out', async () => {
        const billing = make({
            connections: [other],
            primaryConnectionId: 'gh-paying',
            reservation: reserved({
                expiresAt: new Date(Date.now() - 1000).toISOString(),
            }),
        });

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'unbound' },
        );
        expect(billing.primary()).toBeNull();
        expect(billing.reservation()).toBeNull();
    });

    it('drops a reservation billing no longer backs, and settles as without one', async () => {
        const billing = make({
            connections: [other, third],
            primaryConnectionId: 'gl-third',
            reservation: reserved(),
        });

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'bound', primaryConnectionId: 'gl-third' },
        );
        expect(billing.reservation()).toBeNull();
    });

    it('keeps the reservation when the hand-over cannot release the old primary', async () => {
        const billing = make({
            connections: [other, readded],
            primaryConnectionId: 'gh-paying',
            reservation: reserved(),
        });
        billing.licenseService.releaseConnection.mockResolvedValue('failed');

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'failed' },
        );
        expect(billing.reservation()).not.toBeNull();
    });

    it('settles as without a reservation when a stale one cannot be dropped, never throwing', async () => {
        const billing = make({
            connections: [other, third],
            primaryConnectionId: 'gl-third',
            reservation: reserved(),
        });
        billing.parametersService.delete.mockRejectedValue(new Error('db'));

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'bound', primaryConnectionId: 'gl-third' },
        );
    });

    it('a connection with its own subscription is never handed the plan', async () => {
        const billing = make({
            connections: [other, readded],
            primaryConnectionId: 'gh-paying',
            ownLicenceConnectionIds: ['gh-readded'],
            reservation: reserved(),
        });

        await expect(
            billing.service.ensurePrimary(workspace),
        ).resolves.toMatchObject({ status: 'reserved' });
        expect(billing.primary()).toBe('gh-paying');
    });
});

describe('ConnectionBillingService.handOverReservedPlan', () => {
    it('hands the reserved plan to the connection just added', async () => {
        const billing = make({
            connections: [other, readded],
            primaryConnectionId: 'gh-paying',
            reservation: reserved(),
        });

        await billing.service.handOverReservedPlan(workspace);

        expect(billing.primary()).toBe('gh-readded');
    });

    it('asks billing nothing when no plan is reserved', async () => {
        const billing = make({
            connections: [other, readded],
            primaryConnectionId: 'gh-other',
        });

        await billing.service.handOverReservedPlan(workspace);

        expect(
            billing.licenseService.getConnectionLicenses,
        ).not.toHaveBeenCalled();
    });

    it('never throws into adding a connection', async () => {
        const billing = make({
            connections: [other, readded],
            primaryConnectionId: 'gh-paying',
            reservation: reserved(),
        });
        billing.licenseService.getConnectionLicenses.mockRejectedValue(
            new Error('billing down'),
        );

        await expect(
            billing.service.handOverReservedPlan(workspace),
        ).resolves.toBeUndefined();
    });
});

describe('ConnectionBillingService.planReservation', () => {
    it('reads the stored reservation', async () => {
        const billing = make({
            connections: [other],
            reservation: reserved(),
        });

        await expect(
            billing.service.planReservation(workspace),
        ).resolves.toMatchObject({ connectionId: 'gh-paying' });
    });
});
