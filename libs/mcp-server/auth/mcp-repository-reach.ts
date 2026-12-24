import { getMcpPrincipal } from './mcp-principal';
import { McpRepositoryReach, reachOf } from './mcp-repository-scope';

/**
 * A tool that picks a record by its id, or lists records with no repository
 * named, has nothing in its arguments for the authorizer to check: the tool
 * reads the record and asks here whether the credential reaches the
 * repository it is stored for. The authorizer grants the reach on the
 * arguments it hands to the tool, so a tool reads it without knowing how the
 * credential is bound to repositories.
 */
const granted = new WeakMap<object, () => Promise<McpRepositoryReach>>();

/** Called by the authorizer for the arguments it returns. The reach is resolved once, when a tool asks. */
export function grantRepositoryReach(
    args: object,
    resolve: () => Promise<McpRepositoryReach>,
): void {
    let resolved: Promise<McpRepositoryReach> | undefined;
    granted.set(args, () => (resolved ??= resolve()));
}

/**
 * The reach of the call a tool is running. A call that carries a credential
 * and did not come through the authorizer reaches what the credential itself
 * says, and a team key says no repository. A tool called in-process, with no
 * credential, is not a client's call and is not narrowed.
 */
export async function repositoryReach(
    args: unknown,
    extra: unknown,
): Promise<McpRepositoryReach> {
    const resolve =
        args && typeof args === 'object' ? granted.get(args) : undefined;
    if (resolve) return resolve();

    const principal = getMcpPrincipal(extra);
    if (!principal) return reachOf(undefined);
    return principal.kind === 'service'
        ? reachOf(principal.repositories, { writesOwnRepositoriesOnly: true })
        : reachOf([]);
}
