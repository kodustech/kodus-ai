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
    const legacyKeys = keysById.get(selection);
    const value = legacyKeys?.size === 1 ? [...legacyKeys][0] : selection;
    if (value && !options.has(value)) {
        options.set(value, { id: value, fullName: selection });
    }
    return {
        value,
        options: [...options.values()].sort((a, b) =>
            a.fullName.localeCompare(b.fullName),
        ),
    };
}
