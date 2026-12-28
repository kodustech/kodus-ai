import type { AzureReposAuthDetail } from '@libs/integrations/domain/authIntegrations/types/azure-repos-auth-detail';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import { RepositoryDownloadTokenError } from '../github/repository-download-token';

/** The Azure DevOps Services API host; every other host is an Azure DevOps Server. */
export const AZURE_DEVOPS_SERVICES_HOST = 'dev.azure.com';
export const AZURE_RUNTIME_API_VERSION = '7.1';

export interface AzureRuntimeSource {
    /** `https://dev.azure.com/{org}` or the server's collection URL, no trailing slash. */
    apiBase: string;
    /** Lowercase host, no scheme: the Runtime source scope binds a staged archive to it. */
    apiHost: string;
    /** An Azure DevOps Server: dialed through the guarded fetch (gateway-address-guard.ts). */
    server: boolean;
    /** The `Authorization` header value; never logged, never returned. */
    authorization: string;
}

/**
 * Where and how the Runtime reads an Azure Repos connection, from the stored
 * record only. Only a PAT can download (Azure OAuth is not implemented in
 * this integration). `orgUrl` on dev.azure.com or a legacy
 * `*.visualstudio.com` is Azure DevOps Services; any other http(s) host is a
 * server, and its PAT goes to that server only, never to dev.azure.com.
 */
export function azureRuntimeSourceOf(
    auth: AzureReposAuthDetail | undefined,
    decryptToken: (token: string) => string,
): AzureRuntimeSource {
    if (
        (auth?.authMode ?? AuthMode.TOKEN) !== AuthMode.TOKEN ||
        !auth?.token ||
        !auth.orgName
    ) {
        throw new RepositoryDownloadTokenError(
            'unsupported_auth',
            'A source archive needs an Azure Repos personal access token',
        );
    }
    const authorization = `Basic ${Buffer.from(`:${decryptToken(auth.token)}`).toString('base64')}`;
    const server = serverUrlOf(auth.orgUrl);
    if (server) {
        return {
            apiBase: `${server.origin}${server.pathname.replace(/\/+$/, '')}`,
            apiHost: server.host.toLowerCase(),
            server: true,
            authorization,
        };
    }
    return {
        apiBase: `https://${AZURE_DEVOPS_SERVICES_HOST}/${encodeURIComponent(auth.orgName)}`,
        apiHost: AZURE_DEVOPS_SERVICES_HOST,
        server: false,
        authorization,
    };
}

function serverUrlOf(orgUrl: string | undefined): URL | null {
    if (!orgUrl) return null;
    let url: URL;
    try {
        url = new URL(orgUrl);
    } catch {
        return null;
    }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (host === AZURE_DEVOPS_SERVICES_HOST || host.endsWith('.visualstudio.com')) return null;
    return url;
}

/**
 * The Git Items API zip of the whole tree at one commit: `scopePath=/`,
 * `recursionLevel=full`, `$format=zip` (Azure serves no tarball).
 * https://learn.microsoft.com/en-us/rest/api/azure/devops/git/items/get?view=azure-devops-rest-7.1
 */
export function azureArchiveUrl(apiBase: string, projectId: string, repositoryId: string, sha: string): string {
    const query = new URLSearchParams({
        'scopePath': '/',
        'recursionLevel': 'full',
        'versionDescriptor.version': sha,
        'versionDescriptor.versionType': 'commit',
        '$format': 'zip',
        'download': 'true',
        'api-version': AZURE_RUNTIME_API_VERSION,
    });
    return `${apiBase}/${encodeURIComponent(projectId)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/items?${query.toString()}`;
}

/** One file's metadata and text at one commit (Items API, JSON with content). */
export function azureItemAtCommitUrl(apiBase: string, projectId: string, repositoryId: string, path: string, sha: string): string {
    const query = new URLSearchParams({
        'path': path.startsWith('/') ? path : `/${path}`,
        'versionDescriptor.version': sha,
        'versionDescriptor.versionType': 'commit',
        'includeContent': 'true',
        '$format': 'json',
        'api-version': AZURE_RUNTIME_API_VERSION,
    });
    return `${apiBase}/${encodeURIComponent(projectId)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/items?${query.toString()}`;
}

export function azureRepositoryUrl(apiBase: string, projectId: string, repositoryId: string): string {
    return `${apiBase}/${encodeURIComponent(projectId)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}?api-version=${AZURE_RUNTIME_API_VERSION}`;
}

/** `filter` is a prefix match (heads/main also matches heads/main-x): the caller picks the exact name. */
export function azureBranchRefUrl(apiBase: string, projectId: string, repositoryId: string, branch: string): string {
    const query = new URLSearchParams({ 'filter': `heads/${branch}`, 'api-version': AZURE_RUNTIME_API_VERSION });
    return `${apiBase}/${encodeURIComponent(projectId)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/refs?${query.toString()}`;
}
