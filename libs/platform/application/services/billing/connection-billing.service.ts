import { Inject, Injectable } from '@nestjs/common';

import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { createLogger } from '@libs/core/log/logger';
import {
    ILicenseService,
    LICENSE_SERVICE_TOKEN,
} from '@libs/ee/license/interfaces/license.interface';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import { IntegrationEntity } from '@libs/integrations/domain/integrations/entities/integration.entity';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { GitConnectionPlanReservation } from '@libs/organization/domain/parameters/types/configValue.type';

type Workspace = { organizationId: string; teamId: string };

/** Where a reset connection's plan goes: the next connection added, or a remaining one. */
export const NEXT_CONNECTION = 'next';

const RESERVATION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

type StoredReservation = { uuid: string; value: GitConnectionPlanReservation };

/**
 * `bound`: billing keeps the workspace plan and seats on this live
 * connection. `unbound`: nothing is named and none needs to be (one
 * connection, no licence, or every connection billed on its own).
 * `reserved`: billing still names a reset connection, holding the plan for
 * the next connection added until `expiresAt`; no live connection has it.
 * `failed`: billing could not be asked; nothing was changed past that step.
 */
export type PrimaryHandover =
    | { status: 'bound'; primaryConnectionId: string }
    | { status: 'unbound' }
    | { status: 'reserved'; reservedConnectionId: string; expiresAt: string }
    | { status: 'failed' };

/**
 * Which Git connection of a workspace keeps the workspace plan and seats in
 * billing, kept right as connections come and go.
 */
@Injectable()
export class ConnectionBillingService {
    private readonly logger = createLogger(ConnectionBillingService.name);

    constructor(
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,
        @Inject(LICENSE_SERVICE_TOKEN)
        private readonly licenseService: ILicenseService,
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,
    ) {}

    /** The workspace's active Git connections, oldest first. */
    async workspaceConnections(
        workspace: Workspace,
    ): Promise<IntegrationEntity[]> {
        const connections =
            (await this.integrationService.find({
                organization: { uuid: workspace.organizationId },
                team: { uuid: workspace.teamId },
                integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
                status: true,
            })) ?? [];
        return [...connections].sort((a, b) => {
            const at = a.createdAt ? new Date(a.createdAt).getTime() : Infinity;
            const bt = b.createdAt ? new Date(b.createdAt).getTime() : Infinity;
            return at - bt || a.uuid.localeCompare(b.uuid);
        });
    }

    /**
     * Before a connection is removed, its seats stop naming it: a
     * reconnected connection gets a new id. Billing's primary slot is freed
     * once the connection is gone, by `ensurePrimary`.
     */
    async detachSeatsBeforeRemoving(
        workspace: Workspace,
        connectionId: string,
    ): Promise<void> {
        await this.licenseService.detachConnectionSeats(
            workspace,
            connectionId,
        );
    }

    /**
     * Before a connection is removed. When it holds the workspace plan and
     * others remain, records where the plan goes: a remaining connection, or
     * (the default) the next connection added, held for 30 days, after which
     * it falls back to the oldest. Billing keeps naming it until
     * `ensurePrimary` hands the plan over, once the connection is gone.
     * Throws when the choice cannot be stored, before anything is removed.
     */
    async reservePlanBeforeRemoving(
        workspace: Workspace,
        connectionId: string,
        planTo: string = NEXT_CONNECTION,
    ): Promise<void> {
        const remaining = (await this.workspaceConnections(workspace)).filter(
            (c) => c.uuid !== connectionId,
        );
        if (!remaining.length) return;

        const licenses =
            await this.licenseService.getConnectionLicenses(workspace);
        if (licenses && licenses.primaryConnectionId !== connectionId) return;
        if (!licenses) {
            // Billing cannot say who holds the plan: a hold an earlier reset
            // recorded for another connection is kept rather than replaced.
            const existing = await this.readReservation(workspace).catch(
                () => null,
            );
            if (existing && existing.value.connectionId !== connectionId) {
                this.logger.warn({
                    message: 'license_workspace_plan_reservation_kept',
                    context: ConnectionBillingService.name,
                    metadata: {
                        ...workspace,
                        connectionId,
                        heldFor: existing.value.connectionId,
                    },
                });
                return;
            }
        }

        const reservedAt = new Date();
        const reservation: GitConnectionPlanReservation = {
            connectionId,
            remainingConnectionIds: remaining.map((c) => c.uuid),
            ...(planTo !== NEXT_CONNECTION ? { handTo: planTo } : {}),
            reservedAt: reservedAt.toISOString(),
            expiresAt: new Date(
                reservedAt.getTime() + RESERVATION_DAYS * DAY_MS,
            ).toISOString(),
        };
        try {
            await this.parametersService.createOrUpdateConfig(
                ParametersKey.GIT_CONNECTION_PLAN_RESERVATION,
                reservation,
                workspace,
            );
        } catch (error) {
            this.logger.error({
                message: 'license_workspace_plan_reservation_failed',
                context: ConnectionBillingService.name,
                error,
                metadata: { ...workspace, connectionId },
            });
            throw error;
        }
        this.logger.log({
            message: 'license_workspace_plan_reserved',
            context: ConnectionBillingService.name,
            metadata: {
                ...workspace,
                connectionId,
                handTo: reservation.handTo ?? NEXT_CONNECTION,
                expiresAt: reservation.expiresAt,
                billingRead: Boolean(licenses),
            },
        });
    }

    /**
     * Keeps the workspace plan on a live connection: frees a primary that
     * left the workspace, then, once two connections share it (or before a
     * second is added), names the oldest connection billing accepts. A
     * connection billed on its own licence never takes the workspace plan.
     * A held plan stays on the reset connection until a connection is added
     * (or the chosen one takes it), and until it runs out; the reservation
     * is cleared only once that is settled.
     * Safe to repeat, so a pass that failed is completed by the next one.
     */
    async ensurePrimary(
        workspace: Workspace,
        options: { beforeAddingConnection?: boolean } = {},
    ): Promise<PrimaryHandover> {
        const connections = await this.workspaceConnections(workspace);
        const live = new Set(connections.map((connection) => connection.uuid));

        const licenses =
            await this.licenseService.getConnectionLicenses(workspace);
        if (!licenses) return this.failed(workspace, 'read');
        const ownLicence = new Set(licenses.ownLicenceConnectionIds);

        let stored: StoredReservation | null;
        try {
            stored = await this.readReservation(workspace);
        } catch {
            return this.failed(workspace, 'reservation');
        }

        let primary = licenses.primaryConnectionId;
        let successor: string | undefined;
        let expired = false;
        if (stored) {
            const reservation = stored.value;
            expired = Date.parse(reservation.expiresAt) <= Date.now();
            if (live.has(reservation.connectionId)) {
                // Its reset has not removed it yet: nothing to hand over.
                if (expired) {
                    await this.dropReservation(workspace, stored, 'expired');
                }
                stored = null;
            } else if (
                primary === reservation.connectionId ||
                primary == null
            ) {
                // Billing still names it, or a hand-over released it and
                // the bind is still to be done.
                successor = this.successorOf(
                    reservation,
                    connections,
                    ownLicence,
                );
                if (!successor && !expired && primary != null) {
                    return {
                        status: 'reserved',
                        reservedConnectionId: reservation.connectionId,
                        expiresAt: reservation.expiresAt,
                    };
                }
            } else {
                await this.dropReservation(workspace, stored, 'stale');
                stored = null;
            }
        }

        const settled = async (
            handover: PrimaryHandover,
        ): Promise<PrimaryHandover> => {
            if (stored && handover.status !== 'failed') {
                const handedOver =
                    handover.status === 'bound' &&
                    handover.primaryConnectionId === successor;
                await this.dropReservation(
                    workspace,
                    stored,
                    handedOver ? 'handed_over' : 'expired',
                );
                if (handedOver) {
                    this.logger.log({
                        message: 'license_workspace_plan_handed_over',
                        context: ConnectionBillingService.name,
                        metadata: {
                            ...workspace,
                            connectionId: successor,
                            from: stored.value.connectionId,
                        },
                    });
                }
            }
            return handover;
        };

        if (primary && !live.has(primary)) {
            const released = await this.licenseService.releaseConnection(
                workspace,
                primary,
            );
            if (released === 'failed') return this.failed(workspace, 'release');
            this.logger.warn({
                message: 'license_primary_connection_left_released',
                context: ConnectionBillingService.name,
                metadata: { ...workspace, connectionId: primary },
            });
            primary = null;
        }
        if (primary) {
            return settled({ status: 'bound', primaryConnectionId: primary });
        }

        const needsPrimary =
            successor != null ||
            connections.length >= (options.beforeAddingConnection ? 1 : 2);
        if (!needsPrimary) return settled({ status: 'unbound' });

        const candidates = successor
            ? [
                  ...connections.filter((c) => c.uuid === successor),
                  ...connections.filter((c) => c.uuid !== successor),
              ]
            : connections;
        for (const candidate of candidates) {
            if (ownLicence.has(candidate.uuid)) continue;
            const answer = await this.licenseService.bindPrimaryConnection(
                workspace,
                candidate.uuid,
            );
            if (!answer.ok) return this.failed(workspace, 'bind');
            if (!answer.licensed) return settled({ status: 'unbound' });
            if (
                answer.primaryConnectionId &&
                live.has(answer.primaryConnectionId)
            ) {
                return settled({
                    status: 'bound',
                    primaryConnectionId: answer.primaryConnectionId,
                });
            }
        }

        this.logger.warn({
            message: 'license_workspace_plan_unclaimed',
            context: ConnectionBillingService.name,
            metadata: {
                ...workspace,
                connectionIds: [...live],
                ownLicenceConnectionIds: licenses.ownLicenceConnectionIds,
            },
        });
        return settled({ status: 'unbound' });
    }

    /**
     * After a connection was added: a held plan goes to it. Never blocks
     * the add; the daily sweep completes a hand-over that failed here.
     */
    async handOverReservedPlan(workspace: Workspace): Promise<void> {
        try {
            if (!(await this.readReservation(workspace))) return;
            await this.ensurePrimary(workspace);
        } catch (error) {
            this.logger.error({
                message: 'license_workspace_plan_handover_failed',
                context: ConnectionBillingService.name,
                error,
                metadata: { ...workspace },
            });
        }
    }

    /**
     * The stored reservation, as written; not checked against billing.
     * Throws on a malformed one, which is never read as no reservation.
     */
    async planReservation(
        workspace: Workspace,
    ): Promise<GitConnectionPlanReservation | null> {
        return (await this.readReservation(workspace))?.value ?? null;
    }

    private async readReservation(
        workspace: Workspace,
    ): Promise<StoredReservation | null> {
        const parameter = await this.parametersService.findByKey(
            ParametersKey.GIT_CONNECTION_PLAN_RESERVATION,
            workspace,
        );
        const value: unknown = parameter?.configValue;
        // Cleared reservations are kept as `{}`.
        if (
            value == null ||
            (typeof value === 'object' && !Object.keys(value).length)
        ) {
            return null;
        }
        const reservation = value as Partial<GitConnectionPlanReservation>;
        if (
            typeof reservation.connectionId !== 'string' ||
            !Array.isArray(reservation.remainingConnectionIds) ||
            typeof reservation.expiresAt !== 'string' ||
            Number.isNaN(Date.parse(reservation.expiresAt))
        ) {
            this.logger.error({
                message: 'license_workspace_plan_reservation_malformed',
                context: ConnectionBillingService.name,
                metadata: { ...workspace, parameterId: parameter?.uuid },
            });
            throw new Error('malformed workspace plan reservation');
        }
        return {
            uuid: parameter.uuid,
            value: reservation as GitConnectionPlanReservation,
        };
    }

    /**
     * The chosen remaining connection while it is live, else the oldest
     * connection added since the reset. Never one billed on its own licence.
     */
    private successorOf(
        reservation: GitConnectionPlanReservation,
        connections: IntegrationEntity[],
        ownLicence: Set<string>,
    ): string | undefined {
        const eligible = connections.filter((c) => !ownLicence.has(c.uuid));
        if (
            reservation.handTo &&
            eligible.some((c) => c.uuid === reservation.handTo)
        ) {
            return reservation.handTo;
        }
        const kept = new Set(reservation.remainingConnectionIds);
        return eligible.find((c) => !kept.has(c.uuid))?.uuid;
    }

    /**
     * Clears the reservation only while it still holds what this pass read:
     * one a concurrent reset wrote meanwhile stays. Never throws; one left
     * behind is cleared by the next pass.
     */
    private async dropReservation(
        workspace: Workspace,
        stored: StoredReservation,
        reason: 'stale' | 'handed_over' | 'expired',
    ): Promise<void> {
        const metadata = {
            ...workspace,
            connectionId: stored.value.connectionId,
            reason,
            expiresAt: stored.value.expiresAt,
        };
        try {
            const cleared =
                await this.parametersService.compareAndSetConfigValue(
                    stored.uuid,
                    stored.value,
                    {},
                );
            this.logger.log({
                message: cleared
                    ? 'license_workspace_plan_reservation_dropped'
                    : 'license_workspace_plan_reservation_replaced_meanwhile',
                context: ConnectionBillingService.name,
                metadata,
            });
        } catch (error) {
            this.logger.error({
                message: 'license_workspace_plan_reservation_drop_failed',
                context: ConnectionBillingService.name,
                error,
                metadata,
            });
        }
    }

    /**
     * Before the organization gets a second Git connection, seats assigned
     * before connections were recorded become its only connection's, so a
     * user of the new one with the same git id never shares them. Never
     * blocks the add: unattributed seats keep serving every connection.
     */
    async attributeLegacySeatsBeforeAdding(
        workspace: Workspace,
    ): Promise<void> {
        try {
            const organizationConnections =
                (await this.integrationService.find({
                    organization: { uuid: workspace.organizationId },
                    integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
                    status: true,
                })) ?? [];
            if (organizationConnections.length !== 1) return;
            const [only] = organizationConnections;
            await this.licenseService.attributeLegacySeats(workspace, {
                uuid: only.uuid,
                platform: only.platform,
            });
        } catch (error) {
            this.logger.error({
                message: 'license_legacy_seats_attribution_failed',
                context: ConnectionBillingService.name,
                error,
                metadata: { ...workspace },
            });
        }
    }

    private failed(
        workspace: Workspace,
        step: 'read' | 'reservation' | 'release' | 'bind',
    ): PrimaryHandover {
        this.logger.error({
            message: 'license_primary_connection_handover_failed',
            context: ConnectionBillingService.name,
            metadata: { ...workspace, step },
        });
        return { status: 'failed' };
    }
}
