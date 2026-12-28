import * as crypto from 'crypto';
import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';

import { OrganizationParametersKey } from '@libs/core/domain/enums';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';

import {
    BindPrimaryConnectionResult,
    ConsumeTrialReviewCreditResult,
    ILicenseService,
    OrganizationLicenseValidationResult,
    ReleaseConnectionResult,
    SelfHostedLicensePayload,
    SubscriptionStatus,
    UserWithLicense,
    DebitCreditsResult,
    WorkspaceConnectionLicenses,
} from './interfaces/license.interface';

// Ed25519 public key used to verify self-hosted license JWTs.
// This is the public half of the keypair held by Kodus for signing licenses.
const LICENSE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAig1JYVU3PCPOY18JGKsMdcoPeDMrGRCRb5XPZeLniZc=
-----END PUBLIC KEY-----`;

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

type AssignedUserEntry = {
    gitId: string;
    status: 'active' | 'inactive';
    /** Absent on seats assigned before connections were recorded. */
    provider?: string;
    connectionId?: string;
};

/**
 * Whether a seat belongs to the connection a call is routed to. Seats from
 * before connections were recorded serve every connection of the org.
 */
const inConnection = (
    entry: AssignedUserEntry,
    organizationAndTeamData: OrganizationAndTeamData,
) =>
    !organizationAndTeamData.integrationId ||
    !entry.connectionId ||
    entry.connectionId === organizationAndTeamData.integrationId;

/** One instance seat per person: the same id on two providers is two people. */
const identityOf = (entry: AssignedUserEntry) =>
    `${entry.provider ?? 'legacy'}|${entry.gitId}`;

function isLegacyFormat(
    users: unknown,
): users is string[] {
    if (!Array.isArray(users)) return false;
    return users.length === 0 || typeof users[0] === 'string';
}

@Injectable()
export class SelfHostedLicenseService implements ILicenseService {
    private readonly logger = createLogger(SelfHostedLicenseService.name);

    /**
     * Keyed by organization: the key is stored per organization, so one
     * organization's result says nothing about another's.
     */
    private readonly cache = new Map<
        string,
        {
            result: OrganizationLicenseValidationResult;
            expiresAt: number;
        }
    >();

    constructor(
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService: IOrganizationParametersService,
    ) {}

    async validateOrganizationLicense(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<OrganizationLicenseValidationResult> {
        const cacheKey = organizationAndTeamData?.organizationId ?? '';
        const cached = this.cache.get(cacheKey);
        if (cached && Date.now() < cached.expiresAt) {
            return cached.result;
        }

        let token: string | null;
        try {
            token = await this.getLicenseKey(organizationAndTeamData);
        } catch (error) {
            this.logger.error({
                message: 'Could not read the self-hosted license key',
                context: SelfHostedLicenseService.name,
                error,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    teamId: organizationAndTeamData?.teamId,
                },
            });
            // A key that was not read says nothing about the license.
            return { valid: false, unavailable: true };
        }

        try {
            if (!token) {
                return { valid: false };
            }

            const payload = this.verifyAndDecode(token);

            if (!payload) {
                return { valid: false };
            }

            // Check expiration
            const now = Math.floor(Date.now() / 1000);
            if (payload.exp && payload.exp < now) {
                this.logger.warn({
                    message: 'Self-hosted license key has expired',
                    context: SelfHostedLicenseService.name,
                    metadata: {
                        expiredAt: new Date(payload.exp * 1000).toISOString(),
                    },
                });
                return {
                    valid: false,
                    subscriptionStatus: SubscriptionStatus.EXPIRED,
                };
            }

            const result: OrganizationLicenseValidationResult = {
                valid: true,
                subscriptionStatus: SubscriptionStatus.LICENSED_SELF_HOSTED,
                planType: payload.plan,
                numberOfLicenses: payload.seats,
                expiresAt: new Date(payload.exp * 1000).toISOString(),
            };

            this.cache.set(cacheKey, {
                result,
                expiresAt: Date.now() + CACHE_TTL_MS,
            });

            return result;
        } catch (error) {
            this.logger.error({
                message: 'Error validating self-hosted license',
                context: SelfHostedLicenseService.name,
                error,
            });
            return { valid: false };
        }
    }

    async getAllUsersWithLicense(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<UserWithLicense[]> {
        try {
            const assignedUsers = await this.getAssignedUsers(
                organizationAndTeamData,
            );
            return assignedUsers
                .filter(
                    (u) =>
                        u.status === 'active' &&
                        inConnection(u, organizationAndTeamData),
                )
                .map((u) =>
                    organizationAndTeamData.integrationId && !u.connectionId
                        ? {
                              git_id: u.gitId,
                              sharedAcrossConnections: true as const,
                          }
                        : { git_id: u.gitId },
                );
        } catch (error) {
            this.logger.error({
                message: 'Error getting assigned users',
                context: SelfHostedLicenseService.name,
                error,
            });
            return [];
        }
    }

    async getAllUsersEverWithLicense(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<UserWithLicense[]> {
        try {
            const assignedUsers = await this.getAssignedUsers(
                organizationAndTeamData,
            );
            return assignedUsers
                .filter((u) => inConnection(u, organizationAndTeamData))
                .map((u) => ({
                    git_id: u.gitId,
                    status: u.status,
                }));
        } catch (error) {
            this.logger.error({
                message: 'Error getting all users ever with license',
                context: SelfHostedLicenseService.name,
                error,
            });
            return [];
        }
    }

    async assignLicense(
        organizationAndTeamData: OrganizationAndTeamData,
        userGitId: string,
        provider: string,
    ): Promise<boolean> {
        try {
            const validation = await this.validateOrganizationLicense(
                organizationAndTeamData,
            );
            if (!validation.valid) {
                return false;
            }

            const assignedUsers = await this.getAssignedUsers(
                organizationAndTeamData,
            );

            const existing = assignedUsers.find(
                (u) =>
                    u.gitId === userGitId &&
                    inConnection(u, organizationAndTeamData),
            );
            if (existing) {
                if (existing.status === 'active') {
                    return true;
                }

                const maxSeats = validation.numberOfLicenses || 0;
                if (maxSeats > 0) {
                    const globalCount =
                        await this.getGlobalAssignedUsersCount();
                    if (globalCount >= maxSeats) {
                        this.logger.warn({
                            message:
                                'Cannot reactivate license: global seat limit reached',
                            context: SelfHostedLicenseService.name,
                            metadata: {
                                currentGlobal: globalCount,
                                max: maxSeats,
                                userGitId,
                            },
                        });
                        return false;
                    }
                }

                existing.status = 'active';
                await this.saveAssignedUsers(
                    organizationAndTeamData,
                    assignedUsers,
                );
                return true;
            }

            // Check seat limit globally across all orgs
            const maxSeats = validation.numberOfLicenses || 0;
            if (maxSeats > 0) {
                const globalCount = await this.getGlobalAssignedUsersCount();
                if (globalCount >= maxSeats) {
                    this.logger.warn({
                        message:
                            'Cannot assign license: global seat limit reached',
                        context: SelfHostedLicenseService.name,
                        metadata: {
                            currentGlobal: globalCount,
                            max: maxSeats,
                            userGitId,
                        },
                    });
                    return false;
                }
            }

            assignedUsers.push({
                gitId: userGitId,
                status: 'active',
                ...(provider ? { provider: provider.toLowerCase() } : {}),
                ...(organizationAndTeamData.integrationId
                    ? { connectionId: organizationAndTeamData.integrationId }
                    : {}),
            });
            await this.saveAssignedUsers(
                organizationAndTeamData,
                assignedUsers,
            );
            return true;
        } catch (error) {
            this.logger.error({
                message: 'Error assigning license',
                context: SelfHostedLicenseService.name,
                error,
            });
            return false;
        }
    }

    async unassignLicense(
        organizationAndTeamData: OrganizationAndTeamData,
        userGitId: string,
    ): Promise<boolean> {
        const { failed } = await this.unassignLicenses(
            organizationAndTeamData,
            [userGitId],
        );

        return failed.length === 0;
    }

    /**
     * Batched so a bulk prune performs a single read-modify-write of the
     * assigned-users parameter. Revoking one user per call concurrently would
     * lose updates, leaving seats that look released but are still occupied.
     */
    async unassignLicenses(
        organizationAndTeamData: OrganizationAndTeamData,
        userGitIds: string[],
    ): Promise<{ revoked: string[]; failed: string[] }> {
        if (!userGitIds?.length) {
            return { revoked: [], failed: [] };
        }

        try {
            const assignedUsers = await this.getAssignedUsers(
                organizationAndTeamData,
            );
            const revoking = new Set(userGitIds);

            // Revoking a seat the user never held is a no-op, not a failure.
            for (const entry of assignedUsers) {
                if (
                    revoking.has(entry.gitId) &&
                    inConnection(entry, organizationAndTeamData)
                ) {
                    entry.status = 'inactive';
                }
            }

            await this.saveAssignedUsers(organizationAndTeamData, assignedUsers);

            return { revoked: [...userGitIds], failed: [] };
        } catch (error) {
            this.logger.error({
                message: 'Error unassigning licenses',
                context: SelfHostedLicenseService.name,
                error,
            });
            return { revoked: [], failed: [...userGitIds] };
        }
    }

    async consumeTrialReviewCredit(
        _organizationAndTeamData: OrganizationAndTeamData,
        _usageKey?: string,
    ): Promise<ConsumeTrialReviewCreditResult> {
        return {
            allowed: true,
            reason: 'SELF_HOSTED',
        };
    }

    // Trials are a cloud-billing concept; self-hosted installs are licensed
    // via signed keys, so there is nothing to provision here.
    async startTrial(
        _organizationAndTeamData: OrganizationAndTeamData,
        _byok: boolean,
    ): Promise<boolean> {
        return false;
    }

    // Self-hosted seats are one instance-wide pool: there is no per
    // connection licence to bind or release.
    async bindPrimaryConnection(): Promise<BindPrimaryConnectionResult> {
        return { ok: true, licensed: false };
    }

    async releaseConnection(): Promise<ReleaseConnectionResult> {
        return 'not_held';
    }

    async getConnectionLicenses(): Promise<WorkspaceConnectionLicenses> {
        return { primaryConnectionId: null, ownLicenceConnectionIds: [] };
    }

    /**
     * Seats assigned before connections were recorded name none. While the
     * organization had one connection they were all its seats, so they are
     * recorded as its own before another connection could match them.
     */
    async attributeLegacySeats(
        organizationAndTeamData: OrganizationAndTeamData,
        connection: { uuid: string; platform: string },
    ): Promise<void> {
        const assignedUsers = await this.getAssignedUsers(
            organizationAndTeamData,
        );
        const legacy = assignedUsers.filter((entry) => !entry.connectionId);
        if (!legacy.length) return;

        // Only the connection is recorded: the seat keeps being counted by
        // git id across the instance, as before connections.
        for (const entry of legacy) {
            entry.connectionId = connection.uuid;
        }
        await this.saveAssignedUsers(organizationAndTeamData, assignedUsers);
        this.logger.log({
            message: 'license_legacy_seats_attributed',
            context: SelfHostedLicenseService.name,
            metadata: {
                organizationId: organizationAndTeamData.organizationId,
                connectionId: connection.uuid,
                seats: legacy.length,
            },
        });
    }

    async detachConnectionSeats(
        organizationAndTeamData: OrganizationAndTeamData,
        connectionId: string,
    ): Promise<void> {
        const assignedUsers = await this.getAssignedUsers(
            organizationAndTeamData,
        );
        const detached = assignedUsers.filter(
            (entry) => entry.connectionId === connectionId,
        );
        if (!detached.length) return;

        for (const entry of detached) {
            delete entry.connectionId;
        }
        await this.saveAssignedUsers(organizationAndTeamData, assignedUsers);
        this.logger.log({
            message: 'license_connection_seats_detached',
            context: SelfHostedLicenseService.name,
            metadata: {
                organizationId: organizationAndTeamData.organizationId,
                connectionId,
                seats: detached.length,
            },
        });
    }

    // Prepaid credits are a cloud product: self-hosted has no Kodus-routed
    // provider (the id is hidden by isKodusProviderAvailable), so there is
    // never a balance to gate on or a debit to send.
    async getCreditBalance(): Promise<null> {
        return null;
    }

    async listCreditLedger(): Promise<[]> {
        return [];
    }

    async debitCredits(): Promise<DebitCreditsResult> {
        return {
            applied: 0,
            skipped: 0,
            appliedUsd: 0,
            balanceUsd: 0,
            lowBalance: false,
            exhausted: false,
        };
    }

    async createCreditCheckout(): Promise<null> {
        return null;
    }

    private async getAssignedUsers(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<AssignedUserEntry[]> {
        try {
            const param = await this.organizationParametersService.findByKey(
                OrganizationParametersKey.LICENSE_ASSIGNED_USERS,
                organizationAndTeamData,
            );
            if (
                param?.configValue?.users &&
                Array.isArray(param.configValue.users)
            ) {
                const raw = param.configValue.users;
                if (isLegacyFormat(raw)) {
                    return raw.map((id) => ({
                        gitId: id,
                        status: 'active' as const,
                    }));
                }
                return raw as AssignedUserEntry[];
            }
        } catch {
            // Not found yet
        }
        return [];
    }

    private async saveAssignedUsers(
        organizationAndTeamData: OrganizationAndTeamData,
        users: AssignedUserEntry[],
    ): Promise<void> {
        await this.organizationParametersService.createOrUpdateConfig(
            OrganizationParametersKey.LICENSE_ASSIGNED_USERS,
            { users },
            organizationAndTeamData,
        );
    }

    /**
     * Count assigned users across ALL organizations in this instance.
     * Uses a Set to deduplicate users that may appear in multiple orgs.
     */
    private async getGlobalAssignedUsersCount(): Promise<number> {
        try {
            const allParams = await this.organizationParametersService.find({
                configKey: OrganizationParametersKey.LICENSE_ASSIGNED_USERS,
            });

            const identities = new Set<string>();
            const legacyGitIds = new Set<string>();
            for (const param of allParams) {
                const raw = param.configValue?.users;
                if (Array.isArray(raw)) {
                    const entries: AssignedUserEntry[] = isLegacyFormat(raw)
                        ? raw.map((id) => ({
                              gitId: id,
                              status: 'active' as const,
                          }))
                        : (raw as AssignedUserEntry[]);
                    for (const entry of entries) {
                        if (entry.status !== 'active') continue;
                        if (entry.provider) identities.add(identityOf(entry));
                        else legacyGitIds.add(entry.gitId);
                    }
                }
            }

            // A seat without a provider was counted by git id alone, so it
            // still counts once with any seat of the same id.
            const identifiedGitIds = new Set(
                [...identities].map((identity) =>
                    identity.slice(identity.indexOf('|') + 1),
                ),
            );
            const unmatchedLegacy = [...legacyGitIds].filter(
                (gitId) => !identifiedGitIds.has(gitId),
            );
            return identities.size + unmatchedLegacy.length;
        } catch {
            return 0;
        }
    }

    /**
     * Decode and validate the license key without checking expiration.
     * Useful for the status endpoint that needs to show details even for expired keys.
     */
    decodePayload(token: string): SelfHostedLicensePayload | null {
        return this.verifyAndDecode(token);
    }

    /**
     * Clear the in-memory cache (e.g., after activating a new key).
     */
    clearCache(): void {
        this.cache.clear();
    }

    private async getLicenseKey(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string | null> {
        let readError: unknown;
        // Try DB first
        try {
            const param = await this.organizationParametersService.findByKey(
                OrganizationParametersKey.LICENSE_KEY,
                organizationAndTeamData,
            );

            if (param?.configValue) {
                const raw =
                    typeof param.configValue === 'string'
                        ? param.configValue
                        : param.configValue.key;
                return raw ? raw.replace(/\s+/g, '') : null;
            }
        } catch (error) {
            // DB lookup failed, fall through to env var
            readError = error;
        }

        // Fallback to env var. KODUS_LICENSE_KEY is the customer-facing
        // name self-hosted installs use — do NOT rename it (our test
        // provisioning must set this exact var).
        if (process.env.KODUS_LICENSE_KEY) return process.env.KODUS_LICENSE_KEY;
        if (readError) throw readError;
        return null;
    }

    private verifyAndDecode(token: string): SelfHostedLicensePayload | null {
        try {
            const parts = token.split('.');
            if (parts.length !== 3) {
                this.logger.warn({
                    message: 'Invalid JWT format: expected 3 parts',
                    context: SelfHostedLicenseService.name,
                });
                return null;
            }

            const [headerB64, payloadB64, signatureB64] = parts;

            // Verify signature using Ed25519
            const signingInput = `${headerB64}.${payloadB64}`;
            const signature = Buffer.from(
                this.base64UrlToBase64(signatureB64),
                'base64',
            );

            const publicKey = crypto.createPublicKey(LICENSE_PUBLIC_KEY);
            const isValid = crypto.verify(
                null, // Ed25519 doesn't use a separate hash algorithm
                Buffer.from(signingInput),
                publicKey,
                signature,
            );

            if (!isValid) {
                this.logger.warn({
                    message: 'Invalid license key signature',
                    context: SelfHostedLicenseService.name,
                });
                return null;
            }

            const payloadJson = Buffer.from(
                this.base64UrlToBase64(payloadB64),
                'base64',
            ).toString('utf-8');

            return JSON.parse(payloadJson) as SelfHostedLicensePayload;
        } catch (error) {
            this.logger.error({
                message: 'Failed to verify/decode license JWT',
                context: SelfHostedLicenseService.name,
                error,
            });
            return null;
        }
    }

    private base64UrlToBase64(base64url: string): string {
        return base64url
            .replace(/-/g, '+')
            .replace(/_/g, '/')
            .padEnd(base64url.length + ((4 - (base64url.length % 4)) % 4), '=');
    }
}
