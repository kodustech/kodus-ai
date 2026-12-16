import type { RepositoryRow } from "@services/integrations/integrationConfig/fetch";

// Each card represents one connection. Serialize its ID once, with just the
// searchable fields and removal IDs in a single React Server Components string.
type Index = [string | null, [string, string, string][]];
export function packRepositories(rows: RepositoryRow[]) {
    const index: Index = [
        rows[0]?.connectionId ?? null,
        rows.map(({ id, organizationName, name }) => [
            id,
            organizationName,
            name,
        ]),
    ];
    return JSON.stringify(index);
}
export function unpackRepositories(value: string): RepositoryRow[] {
    const [connectionId, rows]: Index = JSON.parse(value);
    return rows.map(([id, organizationName, name]) => ({
        id,
        organizationName,
        name,
        connectionId: connectionId ?? undefined,
    }));
}
