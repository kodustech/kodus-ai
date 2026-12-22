import type { RepositoryOption } from "./repository-combobox";

type Repository = {
    id: string;
    name: string;
    fullName?: string;
    platform?: string;
    host?: string;
};

export const repositoryKey = (
    repository: Pick<Repository, "platform" | "host" | "id"> &
        Partial<Pick<Repository, "name" | "fullName">>,
) =>
    // Without a platform and host, the id alone may name repositories of
    // two instances: keep such an identity apart by its name.
    repository.platform && repository.host
        ? JSON.stringify([repository.platform, repository.host, repository.id])
        : JSON.stringify([
              "unknown-instance",
              repository.fullName || repository.name || "",
              repository.id,
          ]);

/** The repository a filter key names, to ask the API for its scans alone. */
export function repositoryOfKey(
    key: string,
): { id: string; platform?: string; host?: string } | undefined {
    if (!key) return undefined;
    try {
        const parsed: unknown = JSON.parse(key);
        if (Array.isArray(parsed) && typeof parsed[2] === "string")
            return parsed[0] === "unknown-instance"
                ? { id: parsed[2] }
                : { platform: parsed[0], host: parsed[1], id: parsed[2] };
    } catch {
        // An older link: the bare id.
    }
    return { id: key };
}

/** Older links use the provider ID alone. Resolve it only when unambiguous. */
export function repositoryFilter(
    repositories: Repository[],
    selection: string,
) {
    const options = new Map<string, RepositoryOption>();
    const keysById = new Map<string, Set<string>>();
    for (const repo of repositories) {
        const key = repositoryKey(repo);
        if (!options.has(key)) {
            options.set(key, { id: key, fullName: repo.fullName || repo.name });
            const keys = keysById.get(repo.id) ?? new Set<string>();
            keys.add(key);
            keysById.set(repo.id, keys);
        }
    }
    // A link saved before host-less repositories keyed by name holds
    // ["", "", id] (or a platform with no host): read it as the bare id.
    let legacyId = selection;
    // Never the key itself: it is what shows until the list is loaded.
    let name = selection;
    try {
        const parsed: unknown = JSON.parse(selection);
        if (Array.isArray(parsed))
            name =
                (parsed[0] === "unknown-instance" && String(parsed[1])) ||
                "Selected repository";
        if (
            Array.isArray(parsed) &&
            parsed.length === 3 &&
            (!parsed[0] || !parsed[1]) &&
            typeof parsed[2] === "string"
        )
            legacyId = parsed[2];
    } catch {
        // Not a composite key.
    }
    const legacyKeys = keysById.get(legacyId);
    const value = legacyKeys?.size === 1 ? [...legacyKeys][0] : selection;
    if (value && !options.has(value)) {
        options.set(value, { id: value, fullName: name });
    }
    return {
        value,
        options: [...options.values()].sort((a, b) =>
            a.fullName.localeCompare(b.fullName),
        ),
    };
}
