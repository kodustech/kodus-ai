import { MCPServerConfig } from '../mcp-adapter';
import {
    KODUS_ISSUES_INTEGRATION_ID,
    KODUS_MCP_INTEGRATION_ID,
    KODUS_MCP_TOKEN_AUDIENCE,
    MCP_MANAGER_TOKEN_AUDIENCE,
    MCP_MANAGER_TOKEN_ISSUER,
} from '../utils/mcp-auth.constants';
import { createLogger } from '@libs/core/log/logger';
import { TransportType } from '../mcp-adapter';
import { credentialFingerprint } from '../credential-fingerprint';
import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

import { AxiosMCPManagerService } from '@libs/core/infrastructure/config/axios/microservices/mcpManager.axios';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';

type MCPConnection = {
    id: string;
    mcpUrl: string;
    status: string;
    appName: string;
    authUrl: string;
    allowedTools: string[];
};

type Metadata = {
    connection: MCPConnection;
};

type MCPItem = {
    id: string;
    organizationId: string;
    integrationId: string;
    provider: string;
    status: string;
    appName: string;
    mcpUrl: string;
    allowedTools: string[];
    metadata: Metadata;
    // Canonical capability category stamped by the mcp-manager from its registry
    // (e.g. 'task-management'). Single source of truth skills match against.
    category?: string | null;
    createdAt: string;
    updatedAt: string;
    deletedAt: string | null;
};

type MCPData = {
    items: MCPItem[];
};

export type MCPIntegrationItem = {
    id: string;
    name: string;
    appName: string;
    provider: string;
    isConnected?: boolean;
    active?: boolean;
    isDefault?: boolean;
    baseUrl?: string;
    allowedTools?: string[];
};

enum MCPIntegrationAuthType {
    NONE = 'none',
    API_KEY = 'api_key',
    BASIC = 'basic',
    BEARER_TOKEN = 'bearer_token',
    OAUTH2 = 'oauth2',
}

enum MCPIntegrationProtocol {
    HTTP = 'http',
    SSE = 'sse',
}

interface MCPIntegrationEntity {
    id: string;
    active: boolean;
    organizationId: string;
    protocol: MCPIntegrationProtocol;
    baseUrl: string;
    name: string;
    description?: string;
    logoUrl?: string;
    authType: MCPIntegrationAuthType;
    auth?: string;
    headers?: string;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
}

type MCPIntegrationInterface =
    | MCPIntegrationNone
    | MCPIntegrationBearerToken
    | MCPIntegrationApiKey
    | MCPIntegrationBasic
    | MCPIntegrationOAuth2;

interface MCPIntegrationBase extends Omit<
    MCPIntegrationEntity,
    'authType' | 'auth' | 'headers'
> {
    headers?: Record<string, string>;
}

interface MCPIntegrationNone extends MCPIntegrationBase {
    authType: MCPIntegrationAuthType.NONE;
}

interface MCPIntegrationBearerToken extends MCPIntegrationBase {
    authType: MCPIntegrationAuthType.BEARER_TOKEN;
    bearerToken: string;
}

interface MCPIntegrationApiKey extends MCPIntegrationBase {
    authType: MCPIntegrationAuthType.API_KEY;
    apiKey: string;
    apiKeyHeader: string;
}

interface MCPIntegrationBasic extends MCPIntegrationBase {
    authType: MCPIntegrationAuthType.BASIC;
    basicUser: string;
    basicPassword?: string;
}

interface MCPIntegrationOAuth2 extends MCPIntegrationBase {
    authType: MCPIntegrationAuthType.OAUTH2;
    clientId: string;
    clientSecret?: string;
    scopes?: string[];
    accessToken?: string;
    refreshToken?: string;
    tokenExpiry?: number;
}

export { KODUS_ISSUES_INTEGRATION_ID, KODUS_MCP_INTEGRATION_ID };

const REJECTION_REPORT_WINDOW_MS = 10 * 60_000;

@Injectable()
export class MCPManagerService {
    private readonly logger = createLogger(MCPManagerService.name);
    private axiosMCPManagerService: AxiosMCPManagerService;
    /** Refusals already reported, by org:integration:fingerprint → when. */
    private readonly reportedRejections = new Map<string, number>();

    constructor(
        private readonly jwt: JwtService,
        private readonly permissionValidationService: PermissionValidationService,
        private readonly telemetry: TelemetryService,
    ) {
        this.axiosMCPManagerService = new AxiosMCPManagerService();
    }

    private generateToken(organizationId: string): string {
        return this.jwt.sign(
            {
                organizationId,
            },
            {
                secret: process.env.API_JWT_SECRET || '',
                expiresIn: '5m',
                issuer: MCP_MANAGER_TOKEN_ISSUER,
                audience: MCP_MANAGER_TOKEN_AUDIENCE,
            },
        );
    }

    private getAuthHeaders(organizationAndTeamData: OrganizationAndTeamData): {
        Authorization: string;
    } {
        const token = this.generateToken(
            organizationAndTeamData.organizationId,
        );
        return {
            Authorization: `Bearer ${token}`,
        };
    }

    public async getConnections(
        organizationAndTeamData: OrganizationAndTeamData,
        format?: true,
    ): Promise<MCPServerConfig[]>;

    public async getConnections(
        organizationAndTeamData: OrganizationAndTeamData,
        format?: false,
    ): Promise<MCPItem[]>;

    public async getConnections(
        organizationAndTeamData: OrganizationAndTeamData,
        format: boolean = true,
        filters?: {
            provider?: string;
            status?: string;
        },
    ): Promise<MCPItem[] | MCPServerConfig[]> {
        try {
            const limited =
                await this.permissionValidationService.shouldLimitResources(
                    organizationAndTeamData,
                    MCPManagerService.name,
                );

            const { provider, status = 'ACTIVE' } = filters || {};

            const data: MCPData = await this.axiosMCPManagerService.get(
                'mcp/connections',
                {
                    headers: this.getAuthHeaders(organizationAndTeamData),
                    params: { provider, status },
                },
            );

            if (!data) {
                return [];
            }

            const limitedData = limited ? data.items.slice(0, 3) : data.items;

            if (format) {
                const results = await Promise.allSettled(
                    limitedData.map((connection) =>
                        this.formatConnection(
                            connection,
                            organizationAndTeamData.organizationId,
                        ),
                    ),
                );

                const formattedConnections = results
                    .filter(
                        (
                            result,
                        ): result is PromiseFulfilledResult<MCPServerConfig> =>
                            result.status === 'fulfilled',
                    )
                    .map((result) => result.value);

                results.forEach((result, index) => {
                    if (result.status === 'rejected') {
                        this.logger.error({
                            message: `Failed to format connection for app: ${limitedData[index]?.appName}`,
                            context: MCPManagerService.name,
                            error: result.reason,
                            metadata: {
                                organizationId:
                                    limitedData[index]?.organizationId,
                                connection: limitedData[index]?.appName,
                                connectionId: limitedData[index]?.id,
                            },
                        });
                    }
                });

                return formattedConnections;
            }

            return limitedData;
        } catch (error) {
            this.logger.error({
                message: 'Error fetching MCP connections',
                context: MCPManagerService.name,
                error: error,
                metadata: { organizationAndTeamData },
            });
            return [];
        }
    }

    public async getIntegrations(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<MCPIntegrationItem[]> {
        try {
            const data = await this.axiosMCPManagerService.get(
                'mcp/integrations',
                {
                    headers: this.getAuthHeaders(organizationAndTeamData),
                    params: { page: 1, pageSize: 100 },
                },
            );

            return Array.isArray(data) ? data : [];
        } catch (error) {
            this.logger.error({
                message: 'Error fetching MCP integrations',
                context: MCPManagerService.name,
                error: error,
                metadata: { organizationAndTeamData },
            });
            return [];
        }
    }

    public async createKodusMCPIntegration(
        organizationId: string,
    ): Promise<void> {
        try {
            const organizationAndTeamData: OrganizationAndTeamData = {
                organizationId,
            };

            await this.axiosMCPManagerService.post(
                `mcp/integration/kodusmcp`,
                {
                    integrationId: KODUS_MCP_INTEGRATION_ID,
                    baseUrl: this.getKodusMcpEndpoint(),
                },
                {
                    headers: this.getAuthHeaders(organizationAndTeamData),
                },
            );

            void this.telemetry.pluginChanged({
                organizationId,
                pluginId: KODUS_MCP_INTEGRATION_ID,
                pluginName: 'kodusmcp',
                installed: true,
            });
        } catch (error) {
            this.logger.error({
                message: 'Error creating Kodus MCP integration',
                context: MCPManagerService.name,
                error: error,
                metadata: { organizationId },
            });
            return null;
        }
    }

    /**
     * Deletes everything mcp-manager holds for the organization. Throws on
     * failure: the deletion runner retries it.
     */
    public async deleteOrganization(organizationId: string): Promise<{
        connections: number;
        oauthStates: number;
        integrations: number;
    }> {
        return this.axiosMCPManagerService.delete(
            'mcp/organization',
            {},
            { headers: this.getAuthHeaders({ organizationId }) },
        );
    }

    public async deleteConnectionByIntegrationId(
        organizationAndTeamData: OrganizationAndTeamData,
        integrationId: string,
    ): Promise<boolean> {
        try {
            const data: MCPData = await this.axiosMCPManagerService.get(
                'mcp/connections',
                {
                    headers: this.getAuthHeaders(organizationAndTeamData),
                    params: { status: 'ACTIVE' },
                },
            );

            const connection = data?.items?.find(
                (item) => item.integrationId === integrationId,
            );

            if (!connection) {
                return false;
            }

            await this.axiosMCPManagerService.delete(
                `mcp/connections/${connection.id}`,
                {},
                {
                    headers: this.getAuthHeaders(organizationAndTeamData),
                },
            );

            void this.telemetry.pluginChanged({
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                pluginId: integrationId,
                pluginName: connection.appName,
                provider: connection.provider,
                installed: false,
                toolCount: connection.allowedTools?.length,
            });

            return true;
        } catch (error) {
            this.logger.warn({
                message: 'Failed to delete MCP connection by integration ID',
                context: MCPManagerService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    integrationId,
                },
            });
            return false;
        }
    }

    private async formatConnection(
        connection: MCPItem,
        callerOrganizationId: string,
    ): Promise<MCPServerConfig> {
        let headers: Record<string, string> = {};
        let type: string = 'http';
        let url = connection.mcpUrl;
        if (connection.provider === 'custom') {
            const integration =
                await this.fetchCustomIntegrationConfig(connection);

            if (!integration) {
                throw new Error(
                    `Integration not found: ${connection.integrationId}`,
                );
            }

            headers = { ...integration.headers };

            switch (integration.authType) {
                case MCPIntegrationAuthType.BEARER_TOKEN:
                    headers['Authorization'] =
                        `Bearer ${(integration as MCPIntegrationBearerToken).bearerToken}`;
                    break;
                case MCPIntegrationAuthType.API_KEY: {
                    const apiKeyIntegration =
                        integration as MCPIntegrationApiKey;
                    headers[apiKeyIntegration.apiKeyHeader] =
                        apiKeyIntegration.apiKey;
                    break;
                }
                case MCPIntegrationAuthType.BASIC: {
                    const basicIntegration = integration as MCPIntegrationBasic;
                    const credentials = Buffer.from(
                        `${basicIntegration.basicUser}:${basicIntegration.basicPassword ?? ''}`,
                    ).toString('base64');
                    headers['Authorization'] = `Basic ${credentials}`;
                    break;
                }
                case MCPIntegrationAuthType.OAUTH2: {
                    const oauth2Integration =
                        integration as MCPIntegrationOAuth2;
                    if (oauth2Integration.accessToken) {
                        headers['Authorization'] =
                            `Bearer ${oauth2Integration.accessToken}`;
                    }
                    break;
                }
                case MCPIntegrationAuthType.NONE:
                default:
                    break;
            }

            type = integration.protocol;
        }

        // The credential the manager issued for this connection, named so a
        // refusal can be reported against it.
        let issuedCredential: string | undefined;
        if (connection.provider === 'kodusmcp') {
            const config = await this.fetchKodusMcpConnectionConfig(connection);
            if (config?.headers) {
                headers = { ...headers, ...config.headers };
                issuedCredential = credentialFingerprint(config.headers);
            }
        }

        // Stored URLs can predate an endpoint change. Route the first-party
        // integrations to the trusted configuration before attaching
        // credentials: both MCP controllers reject calls without one.
        const firstPartyUrl =
            connection.integrationId === KODUS_MCP_INTEGRATION_ID
                ? () => this.getKodusMcpEndpoint()
                : connection.integrationId === KODUS_ISSUES_INTEGRATION_ID
                  ? () => this.getKodusIssuesMcpEndpoint()
                  : undefined;
        if (firstPartyUrl) {
            // Signed here, not issued by the manager.
            issuedCredential = undefined;
            if (connection.organizationId !== callerOrganizationId)
                throw new Error('Kodus MCP connection organization mismatch');
            url = firstPartyUrl();
            const secret = process.env.API_JWT_SECRET;
            if (!secret) throw new Error('Kodus MCP signing secret is missing');
            headers.Authorization = `Bearer ${this.jwt.sign(
                { organizationId: callerOrganizationId },
                {
                    secret,
                    algorithm: 'HS256',
                    expiresIn: '1h',
                    issuer: KODUS_MCP_TOKEN_AUDIENCE,
                    audience: KODUS_MCP_TOKEN_AUDIENCE,
                },
            )}`;
        }

        return {
            name: connection.appName,
            provider: connection.provider,
            type: type as TransportType,
            url,
            // Only the first-party endpoints come from the platform's own
            // configuration; every other URL is the org's, checked when dialed.
            trusted: !!firstPartyUrl,
            headers,
            retries: 1,
            timeout: 60_000,
            allowedTools: connection.allowedTools,
            // Canonical capability category from the mcp-manager registry, used
            // by skills to match required MCPs by capability (not display name).
            category: connection.category ?? null,
            integrationId: connection.integrationId,
            ...(issuedCredential
                ? {
                      onCredentialRejected: () =>
                          void this.reportRejectedCredential(
                              connection,
                              issuedCredential!,
                          ),
                  }
                : {}),
        };
    }

    /**
     * The MCP server refused a credential the manager issued (revoked, or
     * rotated elsewhere, before its stated expiry). The manager refreshes it,
     * or expires the connection so reviews stop sending it and the plugin
     * page asks to reconnect. Once per credential per window: every review of
     * the organization meets the same refusal.
     */
    private async reportRejectedCredential(
        connection: MCPItem,
        fingerprint: string,
    ): Promise<void> {
        const key = `${connection.organizationId}:${connection.integrationId}:${fingerprint}`;
        const now = Date.now();
        const last = this.reportedRejections.get(key);
        if (last !== undefined && now - last < REJECTION_REPORT_WINDOW_MS)
            return;
        this.reportedRejections.set(key, now);
        for (const [k, at] of this.reportedRejections) {
            if (now - at >= REJECTION_REPORT_WINDOW_MS)
                this.reportedRejections.delete(k);
        }

        try {
            const result = (await this.axiosMCPManagerService.post(
                `mcp/integration/kodusmcp/${connection.integrationId}/credential-rejected`,
                { fingerprint },
                {
                    headers: this.getAuthHeaders({
                        organizationId: connection.organizationId,
                    }),
                },
            )) as { outcome?: string } | undefined;
            this.logger.warn({
                message: `MCP server refused the ${connection.appName} credential; MCP Manager: ${result?.outcome ?? 'no outcome'}`,
                context: MCPManagerService.name,
                metadata: {
                    organizationId: connection.organizationId,
                    integrationId: connection.integrationId,
                    outcome: result?.outcome,
                },
            });
        } catch (error) {
            // Not delivered: the next review that meets the refusal tries again.
            if (this.reportedRejections.get(key) === now)
                this.reportedRejections.delete(key);
            this.logger.warn({
                message: 'Failed to report a refused MCP credential',
                context: MCPManagerService.name,
                error,
                metadata: {
                    organizationId: connection.organizationId,
                    integrationId: connection.integrationId,
                },
            });
        }
    }

    // Same resolution the mcp-manager applies to the managed `/mcp/issues`
    // entry (kodus-mcp.provider.ts resolveManagedBaseUrl): the origin of the
    // configured MCP server.
    private getKodusIssuesMcpEndpoint(): string {
        return new URL('/mcp/issues', this.getKodusMcpEndpoint()).toString();
    }

    private getKodusMcpEndpoint(): string {
        const configuredUrl = process.env.API_KODUS_MCP_SERVER_URL;
        if (!configuredUrl) throw new Error('Kodus MCP endpoint is missing');
        let endpoint: URL;
        try {
            endpoint = new URL(configuredUrl);
        } catch {
            throw new Error('Kodus MCP endpoint is invalid');
        }
        if (
            !['http:', 'https:'].includes(endpoint.protocol) ||
            endpoint.username ||
            endpoint.password
        ) {
            throw new Error('Kodus MCP endpoint is invalid');
        }
        // The MCP controller lives at `/mcp`, and `/mcp/issues` is derived
        // from the origin (as the mcp-manager does), so only that path is
        // accepted; a bare origin points at it. Any other path would send the
        // organization's token to a handler that is not the MCP server.
        const path = endpoint.pathname.replace(/\/+$/, '');
        if (path !== '' && path !== '/mcp') {
            throw new Error('Kodus MCP endpoint is invalid');
        }
        endpoint.pathname = '/mcp';
        return endpoint.toString();
    }

    /**
     * Resolve the auth header(s) for a managed (kodusmcp) connection from the
     * MCP Manager. Native OAuth/token MCPs (Linear, Sentry, Atlassian, …) need a
     * per-org `Authorization` header that the manager mints and refreshes;
     * `none`-auth servers get `{}`. Failures are tolerated so a transient manager
     * hiccup never drops the connection — it falls back to no header.
     */
    private async fetchKodusMcpConnectionConfig(
        connection: MCPItem,
    ): Promise<{ headers?: Record<string, string> } | undefined> {
        try {
            return (await this.axiosMCPManagerService.get(
                `mcp/integration/kodusmcp/${connection.integrationId}/connection-config`,
                {
                    headers: this.getAuthHeaders({
                        organizationId: connection.organizationId,
                    }),
                },
            )) as { headers?: Record<string, string> } | undefined;
        } catch (error) {
            this.logger.warn({
                message: 'Failed to resolve kodusmcp connection config',
                context: MCPManagerService.name,
                error,
                metadata: {
                    organizationId: connection.organizationId,
                    integrationId: connection.integrationId,
                },
            });
            return undefined;
        }
    }

    private async fetchCustomIntegrationConfig(
        connection: MCPItem,
    ): Promise<MCPIntegrationInterface | undefined> {
        const headers = {
            headers: this.getAuthHeaders({
                organizationId: connection.organizationId,
            }),
        };

        return (await this.axiosMCPManagerService.get(
            `mcp/integration/custom/${connection.integrationId}/connection-config`,
            headers,
        )) as MCPIntegrationInterface | undefined;
    }
}
