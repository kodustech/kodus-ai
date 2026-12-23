/**
 * The repositories a credential may name in a tool call. A tool reads a
 * repository by whatever its arguments say (an id, a name, an owner and a
 * name), with the Git credential of the whole connection, so the arguments
 * are checked here, before any tool runs.
 */
export interface McpRepositoryScope {
    id: string;
    /** Every name the repository goes by: bare and with its owner. */
    names: string[];
    /**
     * The last segment of a `group/project` name or address. Another group
     * can hold a project of the same name, so a short name counts only beside
     * a value that names this entry in full.
     */
    short?: string[];
}

/** One repository as the arguments name it: every value has to be of the same repository. */
export type NamedRepository = string[];

/** Not a repository: the scope of a rule that applies to every repository. */
const EVERY_REPOSITORY = 'global';
const MAX_DEPTH = 6;

const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== ''
        ? value
        : typeof value === 'number'
          ? String(value)
          : undefined;

/**
 * A repository is read by its name. An object that gives another identity
 * and leaves the name empty names no repository of any scope: an empty name
 * is not "any". With every identity empty or absent it names nothing at all.
 */
function ofObject(value: Record<string, unknown>): NamedRepository {
    const owner = text(value.owner);
    const name = text(value.name);
    const given = [
        text(value.id),
        name,
        text(value.fullName),
        text(value.full_name),
        owner && name ? `${owner}/${name}` : undefined,
    ].filter((v): v is string => v !== undefined);
    return given.length > 0 && value.name === '' ? [...given, ''] : given;
}

function named(value: unknown): NamedRepository[] {
    if (Array.isArray(value)) return value.flatMap(named);
    if (value && typeof value === 'object') {
        return [ofObject(value as Record<string, unknown>)];
    }
    const single = text(value);
    return single === undefined ? [] : [[single]];
}

/** Every repository the arguments of a tool call name, at any depth. */
export function repositoriesNamed(args: unknown, depth = 0): NamedRepository[] {
    if (!args || typeof args !== 'object' || depth > MAX_DEPTH) return [];
    if (Array.isArray(args)) {
        return args.flatMap((item) => repositoriesNamed(item, depth + 1));
    }
    const found: NamedRepository[] = [];
    // A repositoryId and a repositoryName side by side name one repository,
    // as an id and a name in one object do.
    const record = args as Record<string, unknown>;
    const pairedId = text(record.repositoryId);
    const pairedName =
        typeof record.repositoryName === 'string'
            ? record.repositoryName
            : undefined;
    const paired = pairedId !== undefined && pairedName !== undefined;
    if (paired) {
        found.push(pairedName === '' ? [pairedId, ''] : [pairedId, pairedName]);
    }
    for (const [key, value] of Object.entries(args)) {
        if (paired && (key === 'repositoryId' || key === 'repositoryName')) {
            continue;
        }
        if (
            key === 'repository' ||
            key === 'repositories' ||
            key === 'repositoryData' ||
            key === 'repositoryId' ||
            key === 'repositoryIds' ||
            key === 'repositoryName'
        ) {
            found.push(...named(value));
        } else {
            found.push(...repositoriesNamed(value, depth + 1));
        }
    }
    return found.filter(
        (repository) =>
            repository.length > 0 &&
            !(repository.length === 1 && repository[0] === EVERY_REPOSITORY),
    );
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether one repository of the scope answers to every value the arguments gave. */
export function isInScope(
    scope: readonly McpRepositoryScope[],
    repository: NamedRepository,
): boolean {
    return scope.some((allowed) => {
        const full = (value: string) =>
            value === allowed.id ||
            allowed.names.some((name) => same(name, value));
        const short = (value: string) =>
            (allowed.short ?? []).some((name) => same(name, value));
        return (
            repository.some((value) => value !== '' && full(value)) &&
            repository.every(
                (value) => value !== '' && (full(value) || short(value)),
            )
        );
    });
}

/**
 * The path of a stored repository address (`group/sub/project` of
 * `https://gitlab.com/group/sub/project`), which is how clients spell a
 * GitLab project or a Bitbucket slug.
 */
function addressPath(value: unknown): string | undefined {
    const address = text(value);
    if (!address) return undefined;
    try {
        const path = new URL(address).pathname
            .replace(/\.git$/, '')
            .replace(/^\/+|\/+$/g, '');
        return path || undefined;
    } catch {
        return undefined;
    }
}

/**
 * The scope entry of a repository as the product stores it, with every
 * spelling clients use for that same entry: the stored name, its full name,
 * owner and name, and the path of its stored address (a GitLab path, a
 * Bitbucket workspace and slug). The last segment of a `group/project` name or
 * address is kept apart, as a short name (see McpRepositoryScope.short).
 */
export function scopeOf(repository: {
    id?: unknown;
    name?: unknown;
    fullName?: unknown;
    full_name?: unknown;
    organizationName?: unknown;
    http_url?: unknown;
}): McpRepositoryScope | undefined {
    const id = text(repository?.id);
    if (!id) return undefined;
    const name = text(repository.name);
    const owner = text(repository.organizationName);
    const path = addressPath(repository.http_url);
    const last = (value: string | undefined) =>
        value?.includes('/') ? value.split('/').pop() || undefined : undefined;
    const defined = (values: Array<string | undefined>) => [
        ...new Set(values.filter((v): v is string => v !== undefined)),
    ];
    const names = defined([
        name,
        text(repository.fullName),
        text(repository.full_name),
        owner && name && !name.includes('/') ? `${owner}/${name}` : undefined,
        path,
    ]);
    const short = defined([last(name), last(path)]).filter(
        (value) => !names.some((full) => same(full, value)),
    );
    return short.length > 0 ? { id, names, short } : { id, names };
}

/** A scope read from a token: anything that is not a list of entries is no scope at all. */
export function parseScope(value: unknown): McpRepositoryScope[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const scope: McpRepositoryScope[] = [];
    for (const entry of value) {
        const id = text((entry as { id?: unknown })?.id);
        const names = (entry as { names?: unknown })?.names;
        if (!id || !Array.isArray(names)) return [];
        const short = (entry as { short?: unknown })?.short;
        scope.push({
            id,
            names: names.filter((n): n is string => typeof n === 'string'),
            ...(Array.isArray(short)
                ? {
                      short: short.filter(
                          (n): n is string => typeof n === 'string',
                      ),
                  }
                : {}),
        });
    }
    return scope;
}

/** What a credential reaches among the records stored for repositories. */
export interface McpRepositoryReach {
    /** The repository ids it is limited to; absent when it reaches every repository of the organization. */
    readonly ids?: readonly string[];
    /** A record stored for one repository. */
    holds(repositoryId: unknown): boolean;
    /** A rule or memory: stored for one of those repositories, or for every repository. */
    holdsRule(repositoryId: unknown): boolean;
    /**
     * A rule or memory the credential may create, update or delete. A
     * credential signed for some repositories writes only for those; any other
     * credential writes wherever it reads.
     */
    writesRule(repositoryId: unknown): boolean;
    /** Whether writes are limited to the credential's own repositories. */
    readonly limitedWrites?: boolean;
    /** The only repository of a limited credential, when it reaches exactly one. */
    readonly soleRepository?: string;
}

/** The reach a scope gives; no scope reaches every repository of the organization. */
export function reachOf(
    scope: readonly McpRepositoryScope[] | undefined,
    options: { writesOwnRepositoriesOnly?: boolean } = {},
): McpRepositoryReach {
    if (!scope) {
        return {
            holds: () => true,
            holdsRule: () => true,
            writesRule: () => true,
        };
    }
    const ids = [...new Set(scope.map((repository) => repository.id))];
    const holds = (repositoryId: unknown) => {
        const id = text(repositoryId);
        return id !== undefined && ids.includes(id);
    };
    const holdsRule = (repositoryId: unknown) =>
        repositoryId === undefined ||
        repositoryId === null ||
        repositoryId === '' ||
        repositoryId === EVERY_REPOSITORY ||
        holds(repositoryId);
    const limited = options.writesOwnRepositoriesOnly === true;
    return {
        ids,
        holds,
        holdsRule,
        writesRule: limited ? holds : holdsRule,
        ...(limited ? { limitedWrites: true } : {}),
        ...(limited && ids.length === 1 ? { soleRepository: ids[0] } : {}),
    };
}
