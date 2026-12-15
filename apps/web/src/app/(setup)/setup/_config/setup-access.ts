import { UserRole } from "src/core/enums";

export const WAITING_FOR_OWNER_PATH = "/setup/waiting-for-owner";

/** OAuth providers redirect here after authorization. */
export const MCP_OAUTH_CALLBACK_PATH = "/setup/mcp/oauth";

/**
 * Only the owner sets up a workspace; the API refuses everyone else's setup
 * writes. Anyone else waits on WAITING_FOR_OWNER_PATH until the owner is
 * done, except on the MCP OAuth callback.
 */
export function mustWaitForOwner(
    role: string | undefined,
    currentPath: string | null | undefined,
): boolean {
    if (!role || role === UserRole.OWNER) return false;
    const mayStay =
        currentPath === WAITING_FOR_OWNER_PATH ||
        currentPath === MCP_OAUTH_CALLBACK_PATH ||
        !!currentPath?.startsWith(`${MCP_OAUTH_CALLBACK_PATH}/`);
    return !mayStay;
}
