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
const NOW = new Date('2026-12-07T12:00:00.000Z');

const connection = (uuid: string, createdAt: string) => ({
    uuid,
    createdAt: new Date(createdAt),
});

const paying = connection('gh-paying', '2026-01-01');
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
    stored?: unknown;
    read?: 'fail';
}) => {
    let primary = opts.primaryConnectionId ?? null;
    const own = new Set(opts.ownLicenceConnectionIds ?? []);
    let stored: { uuid: string; configValue: unknown } | null =
        opts.stored !== undefined
            ? { uuid: 'param-1', configValue: opts.stored }
            : null;
    let replaceBeforeCompare: unknown;

    const integrationService = {
        find: jest.fn(async () => opts.connections),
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
                ? stored && { ...stored }
                : null,
        ),
        createOrUpdateConfig: jest.fn(async (_key, value: Reservation) => {
            stored = { uuid: 'param-1', configValue: value };
            return true;
        }),
        compareAndSetConfigValue: jest.fn(
            async (uuid: string, expected: unknown, next: unknown) => {
                if (replaceBeforeCompare !== undefined && stored) {
                    stored.configValue = replaceBeforeCompare;
                }
                if (
                    !stored ||
                    stored.uuid !== uuid ||
                    JSON.stringify(stored.configValue) !==
                        JSON.stringify(expected)
                ) {
                    return false;
                }
                stored.configValue = next;
                return true;
            },
        ),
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
        stored: () => stored?.configValue ?? null,
        replaceBeforeCompare: (value: unknown) => {
            replaceBeforeCompare = value;
        },
    };
};

const held = (over: Partial<Reservation> = {}): Reservation => ({
    connectionId: 'gh-paying',
    remainingConnectionIds: ['gh-other'],
    reservedAt: new Date(NOW.getTime() - DAY_MS).toISOString(),
    expiresAt: new Date(NOW.getTime() + 29 * DAY_MS).toISOString(),
    ...over,
});

const ranOut = (over: Partial<Reservation> = {}) =>
    held({ expiresAt: new Date(NOW.getTime() - 1000).toISOString(), ...over });

beforeEach(() => {
    jest.useFakeTimers({
        doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
    }).setSystemTime(NOW);
});
afterEach(() => jest.useRealTimers());

describe('ConnectionBillingService.reservePlanBeforeRemoving', () => {
    it.each([['next'], [undefined]])(
        'holds the plan for the next connection added (%s), before the connection holding it is removed',
        async (planTo) => {
            const billing = make({
                connections: [paying, other, third],
                primaryConnectionId: 'gh-paying',
            });

            await billing.service.reservePlanBeforeRemoving(
                workspace,
                'gh-paying',
                planTo,
            );

            expect(billing.stored()).toEqual({
                connectionId: 'gh-paying',
                remainingConnectionIds: ['gh-other', 'gl-third'],
                reservedAt: NOW.toISOString(),
                expiresAt: new Date(NOW.getTime() + 30 * DAY_MS).toISOString(),
            });
            expect(
                billing.parametersService.createOrUpdateConfig,
            ).toHaveBeenCalledWith(
                ParametersKey.GIT_CONNECTION_PLAN_RESERVATION,
                expect.any(Object),
                workspace,
            );
            expect(billing.primary()).toBe('gh-paying');
            expect(
                billing.licenseService.releaseConnection,
            ).not.toHaveBeenCalled();
        },
    );

    it('records the remaining connection chosen to take the plan', async () => {
        const billing = make({
            connections: [paying, other, third],
            primaryConnectionId: 'gh-paying',
        });

        await billing.service.reservePlanBeforeRemoving(
            workspace,
            'gh-paying',
            'gl-third',
        );

        expect(billing.stored()).toEqual({
            connectionId: 'gh-paying',
            remainingConnectionIds: ['gh-other', 'gl-third'],
            handTo: 'gl-third',
            reservedAt: NOW.toISOString(),
            expiresAt: new Date(NOW.getTime() + 30 * DAY_MS).toISOString(),
        });
    });

    it.each([
        ['another connection holds the plan', 'gh-other'],
        ['billing names no primary (self-hosted)', null],
    ])('stores nothing when %s', async (_case, primaryConnectionId) => {
        const billing = make({
            connections: [paying, other],
            primaryConnectionId,
        });

        await billing.service.reservePlanBeforeRemoving(workspace, 'gh-paying');

        expect(
            billing.parametersService.createOrUpdateConfig,
        ).not.toHaveBeenCalled();
    });

    it('stores nothing and asks billing nothing when no other connection remains', async () => {
        const billing = make({
            connections: [paying],
            primaryConnectionId: 'gh-paying',
        });

        await billing.service.reservePlanBeforeRemoving(workspace, 'gh-paying');

        expect(
            billing.parametersService.createOrUpdateConfig,
        ).not.toHaveBeenCalled();
        expect(
            billing.licenseService.getConnectionLicenses,
        ).not.toHaveBeenCalled();
    });

    it('stores the choice when billing cannot be read, for a later pass to check', async () => {
        const billing = make({
            connections: [paying, other],
            primaryConnectionId: 'gh-paying',
            read: 'fail',
        });

        await billing.service.reservePlanBeforeRemoving(workspace, 'gh-paying');

        expect(billing.stored()).toEqual({
            connectionId: 'gh-paying',
            remainingConnectionIds: ['gh-other'],
            reservedAt: NOW.toISOString(),
            expiresAt: new Date(NOW.getTime() + 30 * DAY_MS).toISOString(),
        });
    });

    it('keeps a plan already held for another reset connection when billing cannot be read', async () => {
        const earlier = held({
            connectionId: 'gh-earlier',
            remainingConnectionIds: ['gh-paying', 'gh-other'],
        });
        const billing = make({
            connections: [paying, other],
            read: 'fail',
            stored: earlier,
        });

        await billing.service.reservePlanBeforeRemoving(workspace, 'gh-paying');

        expect(billing.stored()).toEqual(earlier);
        expect(
            billing.parametersService.createOrUpdateConfig,
        ).not.toHaveBeenCalled();
    });

    it('fails when the choice cannot be stored, so the reset stops before removing anything', async () => {
        const billing = make({
            connections: [paying, other],
            primaryConnectionId: 'gh-paying',
        });
        billing.parametersService.createOrUpdateConfig.mockRejectedValue(
            new Error('db'),
        );

        await expect(
            billing.service.reservePlanBeforeRemoving(workspace, 'gh-paying'),
        ).rejects.toThrow('db');
    });
});

describe('ConnectionBillingService.ensurePrimary with a held plan', () => {
    it('holds the plan while no connection was added: the oldest is not bound, even before another is added', async () => {
        const reservation = held();
        const billing = make({
            connections: [other],
            primaryConnectionId: 'gh-paying',
            stored: reservation,
        });

        await expect(
            billing.service.ensurePrimary(workspace, {
                beforeAddingConnection: true,
            }),
        ).resolves.toEqual({
            status: 'reserved',
            reservedConnectionId: 'gh-paying',
            expiresAt: reservation.expiresAt,
        });
        expect(billing.licenseService.releaseConnection).not.toHaveBeenCalled();
        expect(
            billing.licenseService.bindPrimaryConnection,
        ).not.toHaveBeenCalled();
    });

    it.each([
        ['the connection added since', [other, readded], held(), 'gh-readded'],
        [
            'the remaining connection chosen',
            [other, third],
            held({
                remainingConnectionIds: ['gh-other', 'gl-third'],
                handTo: 'gl-third',
            }),
            'gl-third',
        ],
    ])(
        'hands the plan to %s and clears the reservation',
        async (_case, connections, reservation, successor) => {
            const billing = make({
                connections,
                primaryConnectionId: 'gh-paying',
                stored: reservation,
            });

            await expect(
                billing.service.ensurePrimary(workspace),
            ).resolves.toEqual({
                status: 'bound',
                primaryConnectionId: successor,
            });
            expect(billing.primary()).toBe(successor);
            expect(billing.stored()).toEqual({});
        },
    );

    it.each([
        [
            'binds the oldest of several',
            [other, third],
            { status: 'bound', primaryConnectionId: 'gh-other' },
            'gh-other',
        ],
        [
            'frees it for a single connection',
            [other],
            { status: 'unbound' },
            null,
        ],
    ])(
        'once the reservation ran out, %s',
        async (_case, connections, handover, primary) => {
            const billing = make({
                connections,
                primaryConnectionId: 'gh-paying',
                stored: ranOut({
                    remainingConnectionIds: connections.map((c) => c.uuid),
                }),
            });

            await expect(
                billing.service.ensurePrimary(workspace),
            ).resolves.toEqual(handover);
            expect(billing.primary()).toBe(primary);
            expect(billing.stored()).toEqual({});
        },
    );

    it('drops a reservation billing no longer backs, and settles as without one', async () => {
        const billing = make({
            connections: [other, third],
            primaryConnectionId: 'gl-third',
            stored: held(),
        });

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'bound', primaryConnectionId: 'gl-third' },
        );
        expect(billing.stored()).toEqual({});
    });

    it('leaves a reservation alone while its connection is still being removed', async () => {
        const reservation = held();
        const billing = make({
            connections: [paying, other],
            primaryConnectionId: 'gh-paying',
            stored: reservation,
        });

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'bound', primaryConnectionId: 'gh-paying' },
        );
        expect(billing.stored()).toEqual(reservation);
    });

    it('clears a reservation that ran out while its connection was never removed', async () => {
        const billing = make({
            connections: [paying, other],
            primaryConnectionId: 'gh-paying',
            stored: ranOut(),
        });

        await billing.service.ensurePrimary(workspace);

        expect(billing.stored()).toEqual({});
    });

    it('keeps the reservation when the old primary cannot be released', async () => {
        const reservation = held();
        const billing = make({
            connections: [other, readded],
            primaryConnectionId: 'gh-paying',
            stored: reservation,
        });
        billing.licenseService.releaseConnection.mockResolvedValue('failed');

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'failed' },
        );
        expect(billing.stored()).toEqual(reservation);
    });

    it('keeps the reservation when binding the successor fails, so the next pass still hands the plan to it', async () => {
        const reservation = held({
            remainingConnectionIds: ['gh-other', 'gl-third'],
        });
        const billing = make({
            connections: [other, third, readded],
            primaryConnectionId: 'gh-paying',
            stored: reservation,
        });
        billing.licenseService.bindPrimaryConnection.mockResolvedValueOnce({
            ok: false,
        });

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'failed' },
        );
        expect(billing.stored()).toEqual(reservation);
        expect(billing.primary()).toBeNull();

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'bound', primaryConnectionId: 'gh-readded' },
        );
        expect(billing.stored()).toEqual({});
    });

    it('never hands the plan to a connection with its own subscription', async () => {
        const reservation = held();
        const billing = make({
            connections: [other, readded],
            primaryConnectionId: 'gh-paying',
            ownLicenceConnectionIds: ['gh-readded'],
            stored: reservation,
        });

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            {
                status: 'reserved',
                reservedConnectionId: 'gh-paying',
                expiresAt: reservation.expiresAt,
            },
        );
        expect(billing.primary()).toBe('gh-paying');
    });

    it('never clears a reservation another reset replaced meanwhile', async () => {
        const replacement = held({
            connectionId: 'gl-third',
            remainingConnectionIds: ['gh-other'],
        });
        const billing = make({
            connections: [other, third],
            primaryConnectionId: 'gl-third',
            stored: held(),
        });
        billing.replaceBeforeCompare(replacement);

        await billing.service.ensurePrimary(workspace);

        expect(billing.stored()).toEqual(replacement);
    });

    it('settles without throwing when a stale reservation cannot be cleared', async () => {
        const billing = make({
            connections: [other, third],
            primaryConnectionId: 'gl-third',
            stored: held(),
        });
        billing.parametersService.compareAndSetConfigValue.mockRejectedValue(
            new Error('db'),
        );

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'bound', primaryConnectionId: 'gl-third' },
        );
    });

    it.each([
        [
            'no expiry',
            { connectionId: 'gh-paying', remainingConnectionIds: [] },
        ],
        ['an expiry that is not a date', held({ expiresAt: 'soon' })],
        ['no remaining list', { connectionId: 'gh-paying', expiresAt: NOW }],
    ])(
        'fails, changing nothing, on a stored reservation with %s',
        async (_case, stored) => {
            const billing = make({
                connections: [other, third],
                primaryConnectionId: 'gh-paying',
                stored,
            });

            await expect(
                billing.service.ensurePrimary(workspace),
            ).resolves.toEqual({ status: 'failed' });
            expect(
                billing.licenseService.releaseConnection,
            ).not.toHaveBeenCalled();
        },
    );

    it('reads a cleared reservation as none', async () => {
        const billing = make({
            connections: [other, third],
            primaryConnectionId: 'gh-paying',
            stored: {},
        });

        await expect(billing.service.ensurePrimary(workspace)).resolves.toEqual(
            { status: 'bound', primaryConnectionId: 'gh-other' },
        );
    });
});

describe('ConnectionBillingService.handOverReservedPlan', () => {
    it('hands the held plan to the connection just added', async () => {
        const billing = make({
            connections: [other, readded],
            primaryConnectionId: 'gh-paying',
            stored: held(),
        });

        await billing.service.handOverReservedPlan(workspace);

        expect(billing.primary()).toBe('gh-readded');
    });

    it.each([
        ['nothing is stored', undefined],
        ['the reservation was cleared', {}],
    ])('asks billing nothing when %s', async (_case, stored) => {
        const billing = make({
            connections: [other, readded],
            primaryConnectionId: 'gh-other',
            stored,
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
            stored: held(),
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
        const reservation = held();
        const billing = make({ connections: [other], stored: reservation });

        await expect(
            billing.service.planReservation(workspace),
        ).resolves.toEqual(reservation);
    });

    it('reads a cleared reservation as none', async () => {
        const billing = make({ connections: [other], stored: {} });

        await expect(
            billing.service.planReservation(workspace),
        ).resolves.toBeNull();
    });

    it('refuses a malformed reservation rather than reading it as none', async () => {
        const billing = make({
            connections: [other],
            stored: held({ expiresAt: 'soon' }),
        });

        await expect(
            billing.service.planReservation(workspace),
        ).rejects.toThrow('malformed');
    });
});
