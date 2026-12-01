import { AmbiguousConnectionException } from '../errors/ambiguous-connection.exception';

/**
 * The connection a connect rewrites, among a workspace's connections of one
 * platform listed oldest first: the one named; none when the caller adds a
 * new one; else the only active one (the oldest inactive one when none is
 * active). With several active and none named it refuses: a connect that
 * lost its intent would otherwise rewrite another connection's credentials.
 */
export function connectionToUpdateAmong<
    T extends { uuid?: string; status?: boolean },
>(
    connections: readonly T[],
    intent: { integrationId?: string; newConnection?: boolean },
): T | undefined {
    if (intent.integrationId) {
        return connections.find(
            (connection) => connection.uuid === intent.integrationId,
        );
    }
    if (intent.newConnection) return undefined;

    const active = connections.filter((connection) => connection.status);
    if (active.length > 1) throw new AmbiguousConnectionException();
    return active[0] ?? connections[0];
}
