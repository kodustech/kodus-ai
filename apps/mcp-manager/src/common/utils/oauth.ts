import { Logger } from '@nestjs/common';
import axios, { AxiosResponse } from 'axios';
import { integrationRequestGuard } from '@libs/llm/gateway-address-guard';
import { createHash, randomBytes } from 'crypto';

/** The provider refused to refresh the grant: the user has to connect again. */
export class OAuthGrantRejectedError extends Error {}

export function generatePKCE() {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}

export function generateState() {
    return randomBytes(16).toString('hex');
}

export function getCanonicalResourceUri(baseUrl: string): string {
    const url = new URL(baseUrl);
    const scheme = url.protocol.toLowerCase();
    const host = url.hostname.toLowerCase();
    const port = url.port ? `:${url.port}` : '';
    const path = url.pathname && url.pathname !== '/' ? url.pathname : '';
    const canonical = `${scheme}//${host}${port}${path}`;
    return canonical.endsWith('/') && path ? canonical.slice(0, -1) : canonical;
}

export function buildWellKnownUrl(base: string, wellKnownName: string): string {
    const u = new URL(base);
    const origin = u.origin;
    const basePath = u.pathname && u.pathname !== '/' ? u.pathname : '';
    const wellKnownPath = `/.well-known/${wellKnownName}${basePath}`;
    return new URL(wellKnownPath, origin).toString();
}

/**
 * Where an authorization server publishes its metadata, in the order the MCP
 * spec tries them: OAuth (RFC 8414) and OpenID Connect discovery, with the
 * issuer's path inserted after `/.well-known/`, then OpenID Connect with it
 * appended.
 */
export function authorizationServerMetadataUrls(issuer: string): string[] {
    const u = new URL(issuer);
    const path = u.pathname.replace(/\/$/, '');
    const urls = [
        `${u.origin}/.well-known/oauth-authorization-server${path}`,
        `${u.origin}/.well-known/openid-configuration${path}`,
    ];
    if (path) {
        urls.push(`${u.origin}${path}/.well-known/openid-configuration`);
    }
    return urls;
}

const logger = new Logger('OAuthDiscovery');

/** How long one OAuth request, a token refresh included, may take. */
export const OAUTH_REFRESH_TIMEOUT_MS = 15_000;
/** How long discovery may take over all the metadata URLs it tries. */
export const OAUTH_DISCOVERY_TIMEOUT_MS = 30_000;
/** OAuth metadata and token answers are a few KB of JSON. */
export const OAUTH_MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * One request to an OAuth server: bounded in time from start to end and in
 * size. A request that got no answer throws a reason of ours and the error
 * code: the HTTP client's own error carries the whole request, and its message
 * can name addresses.
 */
async function askOAuthServer<T>(
    send: (bounds: {
        timeout: number;
        signal: AbortSignal;
        maxContentLength: number;
    }) => Promise<AxiosResponse<T>>,
    deadline?: AbortSignal,
): Promise<AxiosResponse<T>> {
    const ownTime = AbortSignal.timeout(OAUTH_REFRESH_TIMEOUT_MS);
    const signal = deadline ? AbortSignal.any([deadline, ownTime]) : ownTime;
    try {
        return await send({
            timeout: OAUTH_REFRESH_TIMEOUT_MS,
            signal,
            maxContentLength: OAUTH_MAX_RESPONSE_BYTES,
        });
    } catch (error) {
        const { config, code, message } = error as {
            config?: unknown;
            code?: string;
            message?: string;
        };
        if (!config && !signal.aborted) throw error;
        throw Object.assign(
            new Error(
                signal.aborted
                    ? 'The OAuth server took too long to answer'
                    : message?.startsWith('maxContentLength')
                      ? 'The OAuth server sent an answer that is too large'
                      : 'The OAuth server could not be reached',
            ),
            { code },
        );
    }
}

export async function discoverOAuth(baseUrl: string) {
    let rsMetadataUrl = buildWellKnownUrl(baseUrl, 'oauth-protected-resource');
    // Every URL below comes from the org's server or from what it answered:
    // each request is judged by the address it dials (integrationRequestGuard).
    const deadline = AbortSignal.timeout(OAUTH_DISCOVERY_TIMEOUT_MS);
    const read = <T>(url: string) =>
        askOAuthServer<T>(
            (bounds) =>
                axios.get<T>(url, {
                    validateStatus: () => true,
                    ...bounds,
                    ...integrationRequestGuard(url),
                }),
            deadline,
        );
    let rsResp = await read<OAuthProtectedResourceMetadata>(rsMetadataUrl);
    if (rsResp.status >= 400) {
        logger.warn(
            `Error accessing ${rsMetadataUrl}, status: ${rsResp.status}, attempting with root url`,
        );

        rsMetadataUrl = buildWellKnownUrl(
            new URL(baseUrl).origin,
            'oauth-protected-resource',
        );

        rsResp = await read<OAuthProtectedResourceMetadata>(rsMetadataUrl);

        if (rsResp.status >= 400) {
            logger.warn(
                `Error accessing ${rsMetadataUrl}, status: ${rsResp.status}, attempting to proceed without`,
            );
        }
    }

    const rs = rsResp.data || ({} as OAuthProtectedResourceMetadata);
    const authorizationServers = rs.authorization_servers || [];
    if (
        rsResp.status < 400 &&
        (!authorizationServers || authorizationServers.length === 0)
    ) {
        throw new Error('authorization_servers not found in resource metadata');
    }

    // The issuer the resource names, then the server itself, then its origin;
    // each with every metadata URL the MCP spec lists, so an OpenID-only
    // issuer (Microsoft Entra: `…/{tenant}/v2.0/.well-known/openid-configuration`)
    // is found too.
    const issuers = [
        ...new Set([
            authorizationServers?.[0],
            baseUrl,
            new URL(baseUrl).origin,
        ]),
    ].filter(Boolean);
    let asResp: AxiosResponse<OAuthAuthorizationServerMetadata> | undefined;
    for (const url of issuers.flatMap(authorizationServerMetadataUrls)) {
        const resp = await read<OAuthAuthorizationServerMetadata>(url);
        if (resp.status < 400) {
            asResp = resp;
            break;
        }
        logger.error(
            `Error accessing authorization server metadata at ${url}, status: ${resp.status}`,
        );
    }
    if (!asResp) {
        throw new Error('Failed to fetch authorization server metadata');
    }
    const as = asResp.data || ({} as OAuthAuthorizationServerMetadata);

    return {
        rs,
        as,
    };
}

export async function registerOauthClient(
    registrationEndpoint: string,
    redirectUri: string,
    oauthScopes: string[],
): Promise<{ clientId: string; clientSecret: string | undefined }> {
    const registrationBody: any = {
        client_name: 'Kodus MCP Manager',
        client_uri: 'https://kodus.io',
        logo_uri:
            'https://kodus.io/wp-content/uploads/2025/11/Kodus-AI-Logo-6.png',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        ...(oauthScopes?.length > 0 ? { scope: oauthScopes.join(' ') } : {}),
    };

    const regResp = await askOAuthServer((bounds) =>
        axios.post(registrationEndpoint, registrationBody, {
            headers: { 'Content-Type': 'application/json' },
            validateStatus: () => true,
            ...bounds,
            ...integrationRequestGuard(registrationEndpoint),
        }),
    );

    if (regResp.status >= 400) {
        throw new Error(
            `Client registration failed, status: ${regResp.status}: statusText: ${regResp.statusText}`,
        );
    }

    const client = regResp.data || {};
    const clientId: string = client.client_id;
    const clientSecret: string | undefined = client.client_secret;

    if (!clientId) {
        throw new Error('Client registration did not return client_id');
    }

    return { clientId, clientSecret };
}

/** Microsoft Entra sign-in hosts: global, US Government and China clouds. */
const ENTRA_HOSTS = new Set([
    'login.microsoftonline.com',
    'login.microsoftonline.us',
    'login.partner.microsoftonline.cn',
    'login.chinacloudapi.cn',
]);

/**
 * Microsoft Entra's v2.0 endpoints take the resource from the scopes and
 * refuse an authorization request whose `resource` is not exactly the host
 * the scopes name (AADSTS9010010: `https://mcp.dev.azure.com/{org}` against
 * `https://mcp.dev.azure.com/.default`), before the user signs in. The v1
 * endpoints (`/oauth2/authorize`) still need `resource`.
 */
function takesResourceFromScopes(endpoint: string): boolean {
    const url = new URL(endpoint);
    return (
        ENTRA_HOSTS.has(url.hostname.toLowerCase()) &&
        url.pathname.includes('/oauth2/v2.0/')
    );
}

export function buildAuthorizationUrl(params: {
    authorizationEndpoint: string;
    clientId: string;
    redirectUri: string;
    challenge: string;
    state: string;
    baseUrl: string;
    oauthScopes: string[];
}): string {
    const {
        authorizationEndpoint,
        clientId,
        redirectUri,
        challenge,
        state,
        baseUrl,
        oauthScopes,
    } = params;

    const resource = getCanonicalResourceUri(baseUrl);
    const searchParams = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        ...(takesResourceFromScopes(authorizationEndpoint) ? {} : { resource }),
        state,
        ...(oauthScopes?.length > 0 ? { scope: oauthScopes.join(' ') } : {}),
    });

    return `${authorizationEndpoint}?${searchParams.toString()}`;
}

export interface OAuthAuthorizationServerMetadata {
    // REQUIRED
    issuer: string;

    // OPTIONAL BUT COMMON
    authorization_endpoint?: string;
    token_endpoint?: string;
    registration_endpoint?: string;
    jwks_uri?: string;
    scopes_supported?: string[];
    response_types_supported?: string[];
    response_modes_supported?: string[];
    grant_types_supported?: string[];
    token_endpoint_auth_methods_supported?: string[];
    token_endpoint_auth_signing_alg_values_supported?: string[];
    service_documentation?: string;
    ui_locales_supported?: string[];
    op_policy_uri?: string;
    op_tos_uri?: string;

    // PKCE
    code_challenge_methods_supported?: string[];

    // OIDC-related (if the server also supports OpenID Connect)
    subject_types_supported?: string[];
    id_token_signing_alg_values_supported?: string[];
    id_token_encryption_alg_values_supported?: string[];
    id_token_encryption_enc_values_supported?: string[];
    userinfo_endpoint?: string;
    userinfo_signing_alg_values_supported?: string[];
    userinfo_encryption_alg_values_supported?: string[];
    userinfo_encryption_enc_values_supported?: string[];

    // Introspection / Revocation
    introspection_endpoint?: string;
    introspection_endpoint_auth_methods_supported?: string[];
    revocation_endpoint?: string;
    revocation_endpoint_auth_methods_supported?: string[];

    // CORS & Misc
    claim_types_supported?: string[];
    claims_supported?: string[];
    claims_locales_supported?: string[];

    // Catch-all for future extensions
    [key: string]: unknown;
}

export interface OAuthProtectedResourceMetadata {
    // REQUIRED
    resource: string;

    // OPTIONAL
    authorization_servers?: string[];
    jwks_uri?: string;

    // Token introspection / validation
    introspection_endpoint?: string;
    introspection_endpoint_auth_methods_supported?: string[];
    introspection_endpoint_auth_signing_alg_values_supported?: string[];

    // Revocation
    revocation_endpoint?: string;
    revocation_endpoint_auth_methods_supported?: string[];

    // MTLS / DPoP
    dpop_signing_alg_values_supported?: string[];
    mtls_endpoint_aliases?: {
        [key: string]: string;
    };

    // Misc / extensions
    signing_alg_values_supported?: string[];
    encryption_alg_values_supported?: string[];
    encryption_enc_values_supported?: string[];

    // Allow future spec extensions
    [key: string]: unknown;
}

export async function exchangeCodeForTokens(
    endpoint: string,
    params: {
        clientId: string;
        clientSecret?: string;
        code: string;
        redirectUri: string;
        codeVerifier: string;
        resource: string;
        state: string;
    },
) {
    const {
        clientId,
        clientSecret,
        code,
        redirectUri,
        codeVerifier,
        resource,
        state,
    } = params;

    const exchange = (withResource: boolean) =>
        askOAuthServer((bounds) =>
            axios.post(
                endpoint,
                new URLSearchParams({
                    client_id: clientId,
                    ...(clientSecret ? { client_secret: clientSecret } : {}),
                    grant_type: 'authorization_code',
                    code,
                    redirect_uri: redirectUri,
                    code_verifier: codeVerifier,
                    ...(withResource ? { resource } : {}),
                    state,
                }).toString(),
                {
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded',
                    },
                    validateStatus: () => true,
                    ...bounds,
                    ...integrationRequestGuard(endpoint),
                },
            ),
        );

    let tokenResp = await exchange(true);
    // RFC 8707 §2: `invalid_target` is a server refusing the `resource` it
    // was sent. Microsoft Entra does when the resource is not exactly the
    // host its scopes name (`https://mcp.dev.azure.com/.default` against
    // `https://mcp.dev.azure.com/{org}`); it takes the resource from the
    // scopes, so the code is redeemed once more without it.
    if (
        tokenResp.status === 400 &&
        tokenErrorCode(tokenResp) === 'invalid_target'
    ) {
        tokenResp = await exchange(false);
    }

    if (tokenResp.status >= 400) {
        throw new Error(`OAuth token exchange failed${tokenError(tokenResp)}`);
    }

    const parsedTokens = parseTokenResponse(tokenResp);

    return parsedTokens;
}

/**
 * Whether `checkAndRefreshOAuth` would call the token endpoint: there is a
 * refresh token, and the access token expires within five minutes or the
 * resource server already refused it (`force`).
 */
export function shouldRefreshOAuth(
    tokens: TokenData,
    force?: boolean,
): boolean {
    return (
        !!tokens.refreshToken &&
        (!!force || tokens.expiresAt < Date.now() + 5 * 60 * 1000)
    );
}

export async function checkAndRefreshOAuth(
    endpoint: string,
    params: {
        tokens: TokenData;
        clientId: string;
        clientSecret?: string;
        redirectUri: string;
        /**
         * Refresh whatever the stated expiry says: the resource server has
         * already refused the access token (revoked, or rotated elsewhere).
         */
        force?: boolean;
    },
) {
    const { tokens, clientId, clientSecret, redirectUri, force } = params;

    const { refreshToken } = tokens;

    if (shouldRefreshOAuth(tokens, force)) {
        const body = new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: clientId,
            refresh_token: refreshToken,
            ...(clientSecret ? { client_secret: clientSecret } : {}),
            ...(redirectUri ? { redirect_uri: redirectUri } : {}),
        });

        // Bounded: a refresh runs while the grant's refresh lock is held, and
        // a token endpoint that never answers would hold it for good.
        const tokenResp = await askOAuthServer((bounds) =>
            axios.post(endpoint, body.toString(), {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                validateStatus: () => true,
                ...bounds,
                ...integrationRequestGuard(endpoint),
            }),
        );

        // RFC 6749 §5.2: `invalid_grant` is the answer for a refresh token that
        // is revoked or expired; only a new authorization fixes that. Other
        // 400/401 codes (invalid_request, invalid_client) say nothing about
        // the grant.
        if (tokenErrorCode(tokenResp) === 'invalid_grant') {
            throw new OAuthGrantRejectedError(
                `Failed to refresh tokens${tokenError(tokenResp)}`,
            );
        }
        if (tokenResp.status >= 400) {
            throw new Error(`Failed to refresh tokens${tokenError(tokenResp)}`);
        }

        const tokens = parseTokenResponse(tokenResp);

        // RFC 6749 §6: a refresh response MAY omit refresh_token, in which
        // case the current one stays valid — dropping it made the next
        // expiry unrecoverable.
        return {
            ...tokens,
            refreshToken: tokens.refreshToken ?? refreshToken,
        };
    }
}

export interface TokenData {
    accessToken: string;
    tokenType?: string;
    receivedAt?: number;
    expiresIn?: number;
    expiresAt?: number;
    refreshToken?: string;
    scope?: string;
}

/**
 * Why the token endpoint refused, as RFC 6749 §5.2 names it (`error`,
 * `error_description`): Entra's AADSTS code says which setting is wrong.
 * Never the request, which carries the code and the client secret.
 */
function errorBody(response: AxiosResponse): Record<string, unknown> {
    const raw: unknown = response.data;
    if (typeof raw !== 'string') {
        return (raw as Record<string, unknown>) || {};
    }
    try {
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

function tokenErrorCode(response: AxiosResponse): string | undefined {
    const error = errorBody(response).error;
    return typeof error === 'string' ? error : undefined;
}

function tokenError(response: AxiosResponse): string {
    const body = errorBody(response);
    const parts = [
        `status ${response.status}`,
        typeof body.error === 'string' ? body.error : '',
        typeof body.error_description === 'string'
            ? body.error_description.split('\n')[0].slice(0, 300)
            : '',
    ].filter(Boolean);
    return `: ${parts.join(' · ')}`;
}

function parseTokenResponse(response: AxiosResponse): TokenData {
    const tokenSet = response.data || {};
    let parsedTokens = tokenSet;

    if (typeof tokenSet === 'string') {
        try {
            parsedTokens = JSON.parse(tokenSet);
        } catch (error) {
            parsedTokens = {};
            const accessMatch = tokenSet.match(/(?:^|&)access_token=([^&]+)/);
            if (accessMatch) {
                parsedTokens['access_token'] = decodeURIComponent(
                    accessMatch[1],
                );
            }
            const refreshMatch = tokenSet.match(/(?:^|&)refresh_token=([^&]+)/);
            if (refreshMatch) {
                parsedTokens['refresh_token'] = decodeURIComponent(
                    refreshMatch[1],
                );
            }
            const tokenTypeMatch = tokenSet.match(/(?:^|&)token_type=([^&]+)/);
            if (tokenTypeMatch) {
                parsedTokens['token_type'] = decodeURIComponent(
                    tokenTypeMatch[1],
                );
            }
            const expiresMatch = tokenSet.match(/(?:^|&)expires_in=([^&]+)/);
            if (expiresMatch) {
                const n = Number(expiresMatch[1]);
                parsedTokens['expires_in'] = Number.isNaN(n) ? undefined : n;
            }
            const scopeMatch = tokenSet.match(/(?:^|&)scope=([^&]+)/);
            if (scopeMatch) {
                parsedTokens['scope'] = decodeURIComponent(scopeMatch[1]);
            }
        }
    }

    if (!parsedTokens.access_token) {
        throw new Error('Access token not found in response');
    }

    const receivedAt = Date.now();
    const expiresAt = receivedAt + (parsedTokens.expires_in || 0) * 1000;

    return {
        accessToken: parsedTokens.access_token,
        tokenType: parsedTokens.token_type,
        receivedAt,
        expiresIn: parsedTokens.expires_in,
        expiresAt,
        refreshToken: parsedTokens.refresh_token,
        scope: parsedTokens.scope,
    };
}
