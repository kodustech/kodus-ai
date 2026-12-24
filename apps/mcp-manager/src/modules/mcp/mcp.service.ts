import {
    BadRequestException,
    Injectable,
    Logger,
    NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import {
    IntegrationOAuthService,
    RejectedCredentialOutcome,
} from '../integrations/integration-oauth.service';
import {
    MCPIntegrationAuthType,
    MCPIntegrationOAuthStatus,
} from '../integrations/enums/integration.enum';
import { MCPIntegrationInterface } from '../integrations/interfaces/mcp-integration.interface';
import { IntegrationsService } from '../integrations/integrations.service';
import {
    MCPIntegration,
    MCPProviderType,
    MCPTool,
} from '../providers/interfaces/provider.interface';
import { ProviderFactory } from '../providers/provider.factory';
import { KodusMCPProvider } from '../providers/kodusMCP/kodus-mcp.provider';
import { getAuthMethod } from '../providers/kodusMCP/auth-methods';
import { validateTokenSubmission } from '../providers/kodusMCP/token-submission';
import { defaultReadOnlyToolSlugs } from '../providers/read-only-tools';
import { ConnectTokenDto } from './dto/connect-token.dto';
import { CreateIntegrationDto } from './dto/create-integration.dto';
import { FinishOAuthDto } from './dto/finish-oauth.dto';
import { InitiateConnectionDto } from './dto/initiate-connection.dto';
import { InitiateOAuthDto } from './dto/initiate-oauth.dto';
import { withoutHeaderValues } from '../integrations/header-values';
import { QueryDto } from './dto/query.dto';
import { UpdateConnectionDto } from './dto/update-connection.dto';
import {
    MCPConnectionEntity,
    MCPConnectionStatus,
} from './entities/mcp-connection.entity';
import managedMcpServers from '../../config/managed-mcp-servers.json';

// Canonical capability category per managed integration, derived ONCE from the
// registry (managed-mcp-servers.json). This is the single source of truth that
// skills match against (e.g. task-management) — instead of fuzzy-matching the
// human-facing display name, which drifts (e.g. "Git Issues" vs "Github Issues").
const MANAGED_CATEGORY_BY_ID: Record<string, string> = Object.fromEntries(
    (managedMcpServers as Array<{ id: string; category?: string }>)
        .filter((server) => typeof server.category === 'string')
        .map((server) => [server.id, server.category as string]),
);

// Managed integrations Kodus no longer runs. Their connection rows outlive the
// catalog entry, and every review would still try to register them (a 404 per
// server, per review) — and on the free plan, which keeps the OLDEST three
// connections, a dead one can hold the slot a working one needs. They are left
// out of every connection listing; the rows themselves are kept.
//   - context7-default: dropped from the catalog on 2026-07-01 (5702c4c26).
//   - kodus-github-issues-default: replaced by kodus-issues-default on
//     2026-06-12 (c6bc2dd64); /mcp/github-issues no longer exists.
//   - kodus-osv-default: mcp-osv.kodus.io answers 404 "Application not
//     found" (seen 2026-09-30, still on 2026-11-17).
export const RETIRED_MANAGED_INTEGRATION_IDS = [
    'context7-default',
    'kodus-github-issues-default',
    'kodus-osv-default',
];

// The available-integrations catalog comes from a slow per-provider fetch
// (external round-trip), but it's static-ish. Cache it briefly per
// (org, page, size, appName). Connection state is always read live and merged
// afterwards, so isConnected/connectionStatus never go stale on a cache hit.
const INTEGRATIONS_CATALOG_TTL_MS = 5 * 60 * 1000;

@Injectable()
export class McpService {
    private readonly logger = new Logger(McpService.name);

    // Short-lived, request-independent cache of the integrations catalog
    // (see INTEGRATIONS_CATALOG_TTL_MS). Keyed per org + pagination + filter.
    private readonly integrationsCatalogCache = new Map<
        string,
        { expires: number; value: MCPIntegration[] }
    >();

    private getCachedCatalog(key: string): MCPIntegration[] | undefined {
        const entry = this.integrationsCatalogCache.get(key);
        if (!entry) return undefined;
        if (entry.expires <= Date.now()) {
            this.integrationsCatalogCache.delete(key);
            return undefined;
        }
        return entry.value;
    }

    private setCachedCatalog(key: string, value: MCPIntegration[]): void {
        // Bound growth: evict expired entries before inserting a new one.
        const now = Date.now();
        for (const [k, v] of this.integrationsCatalogCache) {
            if (v.expires <= now) this.integrationsCatalogCache.delete(k);
        }
        this.integrationsCatalogCache.set(key, {
            expires: now + INTEGRATIONS_CATALOG_TTL_MS,
            value,
        });
    }

    constructor(
        private providerFactory: ProviderFactory,
        @InjectRepository(MCPConnectionEntity)
        private connectionRepository: Repository<MCPConnectionEntity>,
        private readonly integrationsService: IntegrationsService,
        private readonly configService: ConfigService,
        private readonly integrationOAuthService: IntegrationOAuthService,
    ) {}

    async getConnections(query: QueryDto, organizationId: string) {
        const { page, pageSize, ...where } = query;
        if (
            where.integrationId &&
            RETIRED_MANAGED_INTEGRATION_IDS.includes(where.integrationId)
        ) {
            return { items: [], total: 0 };
        }
        const [items, total] = await this.connectionRepository.findAndCount({
            // organizationId LAST so the auth-derived tenant always wins: a
            // client-supplied `organizationId` in the query must never override
            // it (cross-tenant leak). Defense-in-depth: the field is also gone
            // from QueryDto so it can't be passed at all.
            where: {
                ...where,
                integrationId:
                    where.integrationId ??
                    Not(In(RETIRED_MANAGED_INTEGRATION_IDS)),
                organizationId,
            },
            // Deterministic order: the free-plan cap keeps the first 3
            // connections (libs/mcp-server getConnections slice), so "first"
            // must be stable — oldest connections win.
            order: { createdAt: 'ASC' },
            skip: (page - 1) * pageSize,
            take: pageSize,
        });
        // Stamp the canonical capability category (from the registry) onto each
        // connection so consumers (skills) match by category, not display name.
        const itemsWithCategory = items.map((item) => ({
            ...item,
            category: MANAGED_CATEGORY_BY_ID[item.integrationId] ?? null,
        }));
        return { items: itemsWithCategory, total };
    }

    private async getConnectionById(
        connectionId: string,
        organizationId: string,
    ) {
        return this.connectionRepository.findOne({
            where: { id: connectionId, organizationId },
        });
    }

    async getConnection(connectionId: string, organizationId: string) {
        return this.getConnectionById(connectionId, organizationId);
    }

    async getIntegrations(query: QueryDto, organizationId: string) {
        const { page, pageSize, appName } = query;
        const cacheKey = `${organizationId}:${page}:${pageSize}:${appName ?? ''}`;

        let integrations = this.getCachedCatalog(cacheKey);

        if (!integrations) {
            const providers = this.providerFactory.getProviders();

            const results = await Promise.allSettled(
                providers.map((provider) =>
                    provider.getIntegrations(String(page), pageSize, {
                        appName,
                        organizationId,
                    }),
                ),
            );

            let hadFailure = false;
            integrations = results.flatMap((result, index) => {
                if (result.status === 'fulfilled') {
                    return result.value ?? [];
                }
                hadFailure = true;
                this.logger.error(
                    `Failed to load integrations from provider ${providers[index].constructor.name}`,
                    result.reason instanceof Error
                        ? result.reason.stack
                        : String(result.reason),
                );
                return [];
            });

            // Never cache a degraded catalog from a provider that momentarily
            // failed — only a complete result.
            if (!hadFailure) {
                this.setCachedCatalog(cacheKey, integrations);
            }
        }

        const connections = await this.connectionRepository.find({
            where: { organizationId },
        });
        return integrations?.map((integration) => {
            const connection = connections?.find(
                (connection) => connection.integrationId === integration.id,
            );

            if (integration.provider === 'kodusmcp' && integration.isDefault) {
                return {
                    ...integration,
                    isConnected: true,
                    connectionStatus: MCPConnectionStatus.ACTIVE,
                };
            }

            return {
                ...integration,
                isConnected: !!connection,
                connectionStatus: connection?.status,
            };
        });
    }

    async getIntegration(
        integrationId: string,
        providerType: string,
        organizationId: string,
    ) {
        const provider = this.providerFactory.getProvider(providerType);
        const integration = await provider.getIntegration(
            integrationId,
            organizationId,
        );

        const requiredParams = await this.getIntegrationRequiredParams(
            integrationId,
            providerType,
        );

        const connections = await this.connectionRepository.findOne({
            where: { integrationId, organizationId },
        });

        return {
            ...integration,
            requiredParams,
            isConnected: !!connections,
            connectionStatus: connections?.status,
        };
    }

    getIntegrationRequiredParams(integrationId: string, providerType: string) {
        const provider = this.providerFactory.getProvider(providerType);
        return provider.getIntegrationRequiredParams(integrationId);
    }

    getIntegrationTools(
        integrationId: string,
        organizationId: string,
        providerType: string,
    ) {
        const provider = this.providerFactory.getProvider(providerType);
        return provider.getIntegrationTools(integrationId, organizationId);
    }

    async initiateConnection(
        organizationId: string,
        providerType: string,
        body: InitiateConnectionDto,
    ) {
        const provider = this.providerFactory.getProvider(providerType);

        const data = {
            integrationId: body.integrationId,
            organizationId,
            params: body.authParams,
            allowedTools: body.allowedTools,
        };

        const connection = await provider.initiateConnection(data);

        if (!connection) {
            throw new Error(
                `Failed to initiate connection for integration ${body.integrationId}`,
            );
        }

        const existingConnection = await this.connectionRepository.findOne({
            where: { integrationId: body.integrationId, organizationId },
        });

        const newConnection = {
            integrationId: body.integrationId,
            organizationId,
            status: connection.status,
            provider: providerType,
            mcpUrl: connection.mcpUrl,
            appName: connection.appName,
            allowedTools: connection.allowedTools,
            metadata: {
                connection,
            },
        };

        const updatedConnection = Object.assign(
            existingConnection || {},
            newConnection,
        );

        return this.connectionRepository.save(updatedConnection);
    }

    async updateConnection(body: UpdateConnectionDto, organizationId: string) {
        const { integrationId } = body;
        const connection = await this.connectionRepository.findOne({
            where: { integrationId, organizationId },
        });

        if (!connection) {
            throw new NotFoundException('Connection not found');
        }

        const provider = this.providerFactory.getProvider(connection.provider);

        const updatedConnection = Object.assign(connection, {
            status: provider.statusMap[body.status],
            metadata: {
                ...connection.metadata,
                ...body.metadata,
                connection: {
                    ...(connection.metadata?.connection || {}),
                    status: provider.statusMap[body.status],
                },
            },
        });

        await this.connectionRepository.save(updatedConnection);

        return updatedConnection;
    }

    /**
     * Disconnect a managed integration.
     *
     * Disconnect is keyed on the *integration*, not on a connection row. A
     * plugin can be "connected" purely via its managed OAuth credential
     * (`mcp_integration_oauth`) with no row in `mcp_connections` — the two
     * tables can drift, and the UI still shows it connected because
     * `isConnected` is derived from the credential. In that state the web only
     * has the integrationId (there is no connection PK to send), so this accepts
     * **either** the connection PK or the integrationId.
     *
     * Clearing the managed OAuth credential is what actually disconnects the
     * integration (it flips `hasManagedCredential` → false). The connection row,
     * when present, is deleted too — but its absence must not block the
     * disconnect.
     */
    async deleteConnection(
        connectionIdOrIntegrationId: string,
        organizationId: string,
    ) {
        const ref = connectionIdOrIntegrationId;

        // `id` is a uuid column, so only match it by `id` when the value is
        // actually a uuid — otherwise Postgres throws "invalid input syntax for
        // type uuid". The integrationId is always a safe lookup.
        const isUuid =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
                ref,
            );
        const connection = await this.connectionRepository.findOne({
            where: isUuid
                ? [
                      { id: ref, organizationId },
                      { integrationId: ref, organizationId },
                  ]
                : [{ integrationId: ref, organizationId }],
        });

        // The integration to disconnect: from the row when we have it, else the
        // ref itself (which is the integrationId in the credential-only case).
        const integrationId = connection?.integrationId ?? ref;

        // Always clear the managed OAuth credential — this is what truly
        // disconnects the integration, even when no connection row exists.
        await this.integrationOAuthService.deleteOAuthState(
            organizationId,
            integrationId,
        );

        // Delete the connection row only when it exists.
        if (connection) {
            const provider = this.providerFactory.getProvider(
                connection.provider,
            );
            await provider.deleteConnection(connection.id);
            await this.connectionRepository.delete(connection.id);
        }

        return { message: 'Connection deleted successfully' };
    }

    async updateAllowedTools(
        integrationId: string,
        allowedTools: string[],
        organizationId: string,
    ) {
        const connection = await this.connectionRepository.findOne({
            where: { integrationId, organizationId },
        });

        if (!connection) {
            throw new NotFoundException('Connection not found');
        }

        const updatedConnection = Object.assign(connection, {
            allowedTools: allowedTools,
        });

        await this.connectionRepository.save(updatedConnection);

        return {
            message: 'Allowed tools updated successfully',
            connection: {
                id: updatedConnection.id,
                integrationId: updatedConnection.integrationId,
                allowedTools: updatedConnection.allowedTools,
            },
        };
    }

    async getAvailableTools(
        integrationId: string,
        providerType: string,
        organizationId: string,
    ) {
        const provider = this.providerFactory.getProvider(providerType);

        // Check if provider has getAvailableTools method
        if ('getAvailableTools' in provider) {
            return await (provider as any).getAvailableTools(
                integrationId,
                organizationId,
            );
        }

        // Fallback to getIntegrationTools
        return await provider.getIntegrationTools(
            integrationId,
            organizationId,
        );
    }

    async getSelectedTools(
        integrationId: string,
        providerType: string,
        organizationId: string,
    ) {
        const provider = this.providerFactory.getProvider(providerType);

        // Check if provider has getSelectedTools method
        if ('getSelectedTools' in provider) {
            return await (provider as any).getSelectedTools(
                integrationId,
                organizationId,
            );
        }

        // Fallback: get from connection allowedTools
        const connection = await this.connectionRepository.findOne({
            where: { integrationId, organizationId },
        });

        return connection?.allowedTools || [];
    }

    async updateSelectedTools(
        integrationId: string,
        providerType: string,
        organizationId: string,
        selectedTools: string[],
    ) {
        const provider = this.providerFactory.getProvider(providerType);

        // Check if provider has updateSelectedTools method
        if ('updateSelectedTools' in provider) {
            const result = await (provider as any).updateSelectedTools(
                integrationId,
                organizationId,
                selectedTools,
            );

            // Also update the connection's allowedTools
            const connection = await this.connectionRepository.findOne({
                where: { integrationId, organizationId },
            });

            if (connection) {
                connection.allowedTools = selectedTools;
                await this.connectionRepository.save(connection);
            }

            return result;
        }

        // Fallback: update connection allowedTools
        return await this.updateAllowedTools(
            integrationId,
            selectedTools,
            organizationId,
        );
    }

    async getCustomIntegrations(
        organizationId: string,
        active: boolean = true,
    ) {
        const integrations = await this.integrationsService.find({
            organizationId,
            active,
        });
        return integrations.map(withoutStoredSecrets);
    }

    async getCustomIntegration(
        organizationId: string,
        integrationId: string,
        active: boolean = true,
    ) {
        const integration = await this.integrationsService.findOne({
            organizationId,
            id: integrationId,
            active,
        });
        return integration ? withoutStoredSecrets(integration) : null;
    }

    async getCustomIntegrationConnectionConfig(
        organizationId: string,
        integrationId: string,
    ): Promise<
        | (MCPIntegrationInterface & {
              accessToken?: string;
              refreshToken?: string;
              tokenExpiry?: number;
              scopes?: string[];
          })
        | null
    > {
        try {
            const { integration } =
                await this.integrationsService.getValidAccessToken(
                    integrationId,
                    organizationId,
                );

            if (integration.authType !== MCPIntegrationAuthType.OAUTH2) {
                return integration;
            }

            const { oauthScopes, tokens, ...stored } = integration as any;
            const rest = withoutAuthorizationFlowValues(stored);

            return {
                ...rest,
                scopes: oauthScopes,
                accessToken: tokens?.accessToken,
                refreshToken: tokens?.refreshToken,
                tokenExpiry: tokens?.expiresAt,
            };
        } catch {
            return null;
        }
    }

    /**
     * Resolve the auth header(s) the agent runtime must send for a managed
     * (kodusmcp) connection — refreshed OAuth bearer or a stored static token.
     * Internal use only (consumed by the runtime's connection formatter).
     */
    async getKodusMCPConnectionConfig(
        organizationId: string,
        integrationId: string,
    ): Promise<{ headers: Record<string, string> }> {
        const headers =
            await this.integrationOAuthService.resolveManagedAuthHeaders(
                organizationId,
                integrationId,
            );

        // A lost OAuth grant takes the connection out of the runtime's ACTIVE
        // list until the user connects again (which sets it back to ACTIVE).
        if (
            Object.keys(headers).length === 0 &&
            (await this.integrationOAuthService.getOAuthStatus(
                organizationId,
                integrationId,
            )) === MCPIntegrationOAuthStatus.INACTIVE
        ) {
            await this.expireConnectionOfLostGrant(
                organizationId,
                integrationId,
            );
        }

        return { headers };
    }

    /**
     * An MCP server refused the credential the worker got from
     * getKodusMCPConnectionConfig. Refresh it or, when it is gone for good,
     * expire the connection: the runtime only lists ACTIVE connections, so the
     * reviews stop sending it, and the plugin page asks to reconnect.
     */
    async handleRejectedKodusMcpCredential(
        organizationId: string,
        integrationId: string,
        fingerprint: string,
    ): Promise<{ outcome: RejectedCredentialOutcome }> {
        const outcome =
            await this.integrationOAuthService.handleRejectedCredential(
                organizationId,
                integrationId,
                fingerprint,
            );

        // Both leave the stored credential INACTIVE; the expiry re-checks that
        // in its own statement, so a reconnect in between stays ACTIVE.
        if (outcome === 'grant_lost' || outcome === 'token_rejected') {
            await this.expireConnectionOfLostGrant(
                organizationId,
                integrationId,
            );
        }

        this.logger.warn(
            `MCP server refused the ${integrationId} credential: ${outcome}`,
            { organizationId, integrationId, outcome },
        );
        return { outcome };
    }

    /**
     * Expire the connection only while its stored credential (OAuth grant or
     * refused static token) is still INACTIVE, in the same statement: a
     * reconnect that saved an ACTIVE credential in between must not be
     * overwritten with EXPIRED.
     */
    private async expireConnectionOfLostGrant(
        organizationId: string,
        integrationId: string,
    ): Promise<void> {
        await this.connectionRepository
            .createQueryBuilder()
            .update()
            .set({ status: MCPConnectionStatus.EXPIRED })
            .where('"organizationId" = :organizationId', { organizationId })
            .andWhere('"integrationId" = :integrationId', { integrationId })
            .andWhere(
                `EXISTS (SELECT 1 FROM "mcp-manager"."mcp_integration_oauth" o
                    WHERE o."organizationId" = :organizationId
                      AND o."integrationId" = :integrationId
                      AND o."status" = :inactive)`,
                { inactive: MCPIntegrationOAuthStatus.INACTIVE },
            )
            .execute();
    }

    /**
     * Connect a managed (kodusmcp) integration using a user-supplied static
     * token (bring-your-own-token auth method). Validates the submission against
     * the selected method, stores the encrypted credential, and upserts an
     * ACTIVE connection row tagged with the chosen method.
     */
    async connectManagedToken(
        organizationId: string,
        integrationId: string,
        dto: ConnectTokenDto,
    ) {
        const provider = this.providerFactory.getProvider(
            'kodusmcp',
        ) as KodusMCPProvider;

        const methods = provider.getAuthMethods(integrationId);
        const method = getAuthMethod(methods, dto.authMethod);

        if (!method) {
            throw new BadRequestException(
                `Unknown auth method "${dto.authMethod}" for integration ${integrationId}`,
            );
        }

        const credential = validateTokenSubmission(method, {
            secret: dto.secret,
            fields: dto.fields,
        });

        await this.integrationOAuthService.saveTokenCredential(
            organizationId,
            integrationId,
            credential,
        );

        // Verify the credential actually works before marking connected. A
        // valid integration exposes tools; bad credentials throw or list none.
        let tools: MCPTool[] = [];
        try {
            tools = await provider.verifyManagedConnection(
                integrationId,
                organizationId,
            );
        } catch (error) {
            this.logger.warn(
                `Token verification failed for ${integrationId}`,
                error instanceof Error ? error.stack : String(error),
            );
        }

        if (tools.length === 0) {
            // Roll back the just-saved (bad) credential so the user can retry.
            await this.integrationOAuthService.deleteOAuthState(
                organizationId,
                integrationId,
            );
            throw new BadRequestException(
                `Could not connect with the provided credentials. Please check them and try again.`,
            );
        }

        const allowedTools = dto.allowedTools?.length
            ? dto.allowedTools
            : defaultReadOnlyToolSlugs(tools);

        return this.upsertManagedConnection(
            organizationId,
            integrationId,
            method.id,
            allowedTools,
        );
    }

    /**
     * Create or update the ACTIVE `mcp_connections` row for a managed (kodusmcp)
     * integration once its credential is in place — used by both the token path
     * and the OAuth finalize. Without this, OAuth-connected integrations had no
     * connection row, so the UI couldn't tell they were connected.
     *
     * Defaults `allowedTools` to the read-only set (verification use case) when
     * none is given; tool-listing failures fall back to "all" so a transient
     * hiccup never blocks the connection.
     */
    private async upsertManagedConnection(
        organizationId: string,
        integrationId: string,
        authMethodId: string,
        allowedToolsOverride?: string[],
    ) {
        const provider = this.providerFactory.getProvider(
            'kodusmcp',
        ) as KodusMCPProvider;

        const config = provider.getManagedConfig(integrationId);

        let allowedTools = allowedToolsOverride;
        if (!allowedTools?.length) {
            try {
                const tools = await provider.getIntegrationTools(
                    integrationId,
                    organizationId,
                );
                allowedTools = defaultReadOnlyToolSlugs(tools);
            } catch (error) {
                this.logger.warn(
                    `Failed to list tools for ${integrationId}; defaulting to all tools`,
                    error instanceof Error ? error.stack : String(error),
                );
                allowedTools = [];
            }
        }

        const existingConnection = await this.connectionRepository.findOne({
            where: { integrationId, organizationId },
        });

        const newConnection = {
            integrationId,
            organizationId,
            provider: 'kodusmcp',
            status: MCPConnectionStatus.ACTIVE,
            appName: config.name,
            mcpUrl: config.baseUrl,
            allowedTools,
            metadata: {
                ...(existingConnection?.metadata ?? {}),
                authMethod: authMethodId,
            },
        };

        return this.connectionRepository.save(
            Object.assign(existingConnection || {}, newConnection),
        );
    }

    async createIntegration(
        organizationId: string,
        providerType: string,
        createIntegrationDto: CreateIntegrationDto,
    ) {
        const { integrationId, baseUrl, authType, name, protocol } =
            createIntegrationDto;

        if (providerType === 'kodusmcp') {
            return this.createKodusMCPIntegration(
                organizationId,
                integrationId,
                baseUrl || '',
            );
        }

        if (providerType === 'custom') {
            // baseUrl is already validated in DTO
            if (!name || !authType || !protocol) {
                throw new Error(
                    'name, authType and protocol are required for custom integrations',
                );
            }

            return withoutStoredColumns(
                await this.integrationsService.createIntegration(
                    organizationId,
                    createIntegrationDto,
                ),
            );
        }

        throw new Error(`Provider type ${providerType} not supported`);
    }

    async createKodusMCPIntegration(
        organizationId: string,
        integrationId: string,
        mcpUrl: string,
    ) {
        const providerType = 'kodusmcp';

        if (!integrationId) {
            throw new Error('integrationId is required in request body');
        }

        const providerInstance = this.providerFactory.getProvider(providerType);
        const integration =
            await providerInstance.getIntegration(integrationId);
        const tools = await providerInstance.getIntegrationTools(
            integrationId,
            organizationId,
        );

        const existingConnection = await this.connectionRepository.findOne({
            where: { integrationId, organizationId, provider: providerType },
        });

        if (existingConnection) {
            return {
                message:
                    'Kodus MCP integration already exists for this organization',
                connection: {
                    id: existingConnection.id,
                    integrationId: existingConnection.integrationId,
                    provider: existingConnection.provider,
                    status: existingConnection.status,
                    appName: existingConnection.appName,
                    mcpUrl: existingConnection.mcpUrl,
                    allowedTools: existingConnection.allowedTools,
                    createdAt: existingConnection.createdAt,
                },
            };
        }

        const allowedTools = tools.map((tool) => tool.slug);
        // The catalog's URL wins: a managed integration's credential (its OAuth
        // bearer or stored token) is sent to this URL on every call, so a URL in
        // the request body must not replace it. Only an integration the catalog
        // gives no URL (the first-party Kodus MCP, re-pinned to the platform's
        // configuration when it connects) takes the one it was created with.
        const resolvedMcpUrl = integration?.baseUrl || mcpUrl || '';
        if (integration?.baseUrl && mcpUrl && mcpUrl !== integration.baseUrl) {
            this.logger.warn(
                'Ignored a managed MCP URL sent in the request body; the catalog URL is used',
                { organizationId, integrationId },
            );
        }

        // Create new connection
        const newConnection = this.connectionRepository.create({
            organizationId,
            integrationId,
            provider: providerType,
            status: MCPConnectionStatus.ACTIVE,
            appName: integration.appName,
            mcpUrl: resolvedMcpUrl,
            allowedTools: allowedTools || [],
            metadata: {
                description: `${providerType} integration for organization`,
                autoCreated: true,
                createdAt: new Date().toISOString(),
            },
        });

        const savedConnection =
            await this.connectionRepository.save(newConnection);

        return {
            message: 'Kodus MCP integration created successfully',
            connection: {
                id: savedConnection.id,
                integrationId: savedConnection.integrationId,
                provider: savedConnection.provider,
                status: savedConnection.status,
                appName: savedConnection.appName,
                mcpUrl: savedConnection.mcpUrl,
                allowedTools: savedConnection.allowedTools,
                createdAt: savedConnection.createdAt,
            },
        };
    }

    async editIntegration(
        organizationId: string,
        providerType: string,
        integrationId: string,
        updateIntegrationDto: CreateIntegrationDto,
    ) {
        if (providerType !== 'custom') {
            throw new Error(
                `Editing integrations is only supported for custom provider type`,
            );
        }

        return withoutStoredColumns(
            await this.integrationsService.editIntegration(
                organizationId,
                integrationId,
                updateIntegrationDto,
            ),
        );
    }

    async deleteIntegration(
        organizationId: string,
        providerType: string,
        integrationId: string,
    ) {
        if (providerType !== 'custom') {
            throw new Error(
                `Deleting integrations is only supported for custom provider type`,
            );
        }

        const connections = await this.connectionRepository.find({
            where: { integrationId, organizationId },
        });

        if (connections.length > 0) {
            throw new Error(
                `Cannot delete integration with active connections. Please delete associated connections first.`,
            );
        }

        await this.integrationsService.deleteIntegration(
            organizationId,
            integrationId,
        );

        return { message: 'Integration deleted successfully' };
    }

    async initiateOAuthIntegration(
        organizationId: string,
        body: InitiateOAuthDto,
        provider: string,
    ) {
        const { integrationId } = body;

        if (!organizationId || !integrationId) {
            throw new Error('organizationId and integrationId are required');
        }

        if (provider === MCPProviderType.CUSTOM) {
            const authUrl = await this.integrationsService.initiateOAuthFlow({
                organizationId,
                integrationId,
            });

            return { authUrl };
        }

        if (provider === MCPProviderType.KODUSMCP) {
            const mcpProvider = this.providerFactory.getProvider(
                MCPProviderType.KODUSMCP,
            );

            if (typeof mcpProvider.initiateManagedOAuth !== 'function') {
                throw new Error(
                    'KodusMCP provider does not support managed OAuth initiation',
                );
            }

            const authUrl = await mcpProvider.initiateManagedOAuth(
                organizationId,
                integrationId,
                body.authMethod,
            );

            return { authUrl };
        }

        throw new Error(`Provider ${provider} does not support OAuth flow`);
    }

    async finalizeOAuthIntegration(
        organizationId: string,
        body: FinishOAuthDto,
        provider: string,
    ) {
        const { integrationId, code, state } = body;

        if (!organizationId || !integrationId || !code || !state) {
            throw new Error(
                'organizationId, integrationId, code and state are required',
            );
        }

        if (provider === MCPProviderType.CUSTOM) {
            return await this.integrationsService.finalizeOAuthFlow({
                organizationId,
                integrationId,
                code,
                state,
            });
        }

        if (provider === MCPProviderType.KODUSMCP) {
            const mcpProvider = this.providerFactory.getProvider(
                MCPProviderType.KODUSMCP,
            );

            if (typeof mcpProvider.finalizeManagedOAuth !== 'function') {
                throw new Error(
                    'KodusMCP provider does not support managed OAuth finalization',
                );
            }

            await mcpProvider.finalizeManagedOAuth({
                organizationId,
                integrationId,
                code,
                state,
            });

            // Create the connection row so the integration reads as connected
            // (the OAuth grant is now ACTIVE). Tag it with the integration's
            // OAuth method.
            const kodusProvider = mcpProvider as KodusMCPProvider;
            const oauthMethod = kodusProvider
                .getAuthMethods(integrationId)
                .find(
                    (method) => method.type === MCPIntegrationAuthType.OAUTH2,
                );

            await this.upsertManagedConnection(
                organizationId,
                integrationId,
                oauthMethod?.id ?? 'oauth',
            );

            return { message: 'OAuth integration finalized' };
        }

        throw new Error(`Provider ${provider} does not support OAuth flow`);
    }
}

/**
 * What the authorization step of an OAuth integration keeps between its start
 * and its callback. Only that step reads them, from the store: no response
 * carries them, the connection config of the service caller included.
 */
const AUTHORIZATION_FLOW_VALUES = [
    'codeVerifier',
    'codeChallenge',
    'state',
] as const;

/**
 * The credentials an integration was saved with are only ever written: the
 * edit form asks for them again, and the calls to the server read them from
 * the store. A response never carries them back, nor its header values.
 */
const STORED_SECRETS = [
    'bearerToken',
    'apiKey',
    'basicPassword',
    'clientSecret',
    'tokens',
    ...AUTHORIZATION_FLOW_VALUES,
] as const;

function without<T extends object>(integration: T, keys: readonly string[]): T {
    const copy = { ...integration } as Record<string, unknown>;
    for (const key of keys) {
        delete copy[key];
    }
    return copy as T;
}

export function withoutAuthorizationFlowValues<T extends object>(
    integration: T,
): T {
    return without(integration, AUTHORIZATION_FLOW_VALUES);
}

/**
 * The saved row, as create and edit return it, holds the credentials and the
 * headers encrypted in `auth` and `headers`; the response leaves both out.
 */
function withoutStoredColumns<T extends object>(row: T): T {
    return row ? without(row, ['auth', 'headers']) : row;
}

export function withoutStoredSecrets<T extends object>(integration: T): T {
    const copy = without(integration, STORED_SECRETS) as T & {
        headers?: Record<string, string>;
    };
    if ('headers' in copy) {
        copy.headers = withoutHeaderValues(copy.headers);
    }
    return copy;
}
