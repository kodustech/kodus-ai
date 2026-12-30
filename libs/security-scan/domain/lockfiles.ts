import { isNonProductionPath } from './scan-units';

/**
 * Pinned dependencies of the ecosystems besides npm's package-lock.json and
 * pnpm-lock.yaml, under the names OSV uses. Only exact versions that a
 * lockfile (or a `==` requirement) pins, and only packages resolved from the
 * public registry: a workspace, path, git or private-source entry names the
 * customer's own code, so it is skipped and the read is marked partial.
 */
export type Ecosystem =
    | 'npm'
    | 'PyPI'
    | 'Go'
    | 'crates.io'
    | 'RubyGems'
    | 'Packagist'
    | 'GitHub Actions';
/** Actions come from workflow files, not lockfiles: see github-actions.ts. */
export const GITHUB_ACTIONS = 'GitHub Actions' as const;
/** Ecosystems whose versions order as semantic versions. */
export const SEMVER_ECOSYSTEMS: readonly Ecosystem[] = [
    'npm',
    'Go',
    'crates.io',
    GITHUB_ACTIONS,
];
export type Pinned = {
    name: string;
    version: string;
    /** A dependency the repository declares itself. */
    direct?: true;
    dev?: true;
};
export type Lockfile = {
    ecosystem: Ecosystem;
    packages: Pinned[];
    /** Entries left out: not from the public registry, or not pinned. */
    skipped: number;
};

const LOCKFILES: [RegExp, Ecosystem][] = [
    [/^yarn\.lock$/, 'npm'],
    [/^requirements[\w.-]*\.txt$/, 'PyPI'],
    [/^(poetry\.lock|uv\.lock|Pipfile\.lock)$/, 'PyPI'],
    [/^go\.mod$/, 'Go'],
    [/^Cargo\.lock$/, 'crates.io'],
    [/^Gemfile\.lock$/, 'RubyGems'],
    [/^composer\.lock$/, 'Packagist'],
];
/** Which ecosystem a lockfile belongs to; undefined for anything else. */
export function lockfileEcosystem(path: string): Ecosystem | undefined {
    const file = path.split('/').pop() ?? '';
    return LOCKFILES.find(([re]) => re.test(file))?.[1];
}

/** Any lockfile the inventory reads, npm and pnpm included. */
export const isLockfile = (path: string) =>
    /(^|\/)(package-lock\.json|pnpm-lock\.yaml)$/.test(path) ||
    !!lockfileEcosystem(path);

const NAME = /^[\w@./:+-]{1,160}$/;
const VERSION = /^\d+(\.\d+)*([.+-]?[\w.+-]*)?$/;
const valid = (p: Pinned) =>
    NAME.test(p.name) && p.version.length <= 64 && VERSION.test(p.version);

/** TOML `[[package]]` tables as text: name, version and the source line. */
function tomlTables(body: string) {
    return body
        .split(/^\[\[package\]\][ \t]*$/m)
        .slice(1)
        .map((block) => {
            const table = block.split(/^\[\[/m)[0];
            const value = (key: string) =>
                new RegExp('^' + key + '\\s*=\\s*"([^"]*)"', 'm').exec(
                    table,
                )?.[1];
            return {
                name: value('name'),
                version: value('version'),
                source: /^source\s*=\s*(.*)$/m.exec(table)?.[1]?.trim(),
                /** Poetry: `[package.source]` names a non-default index. */
                poetrySource: /^\[package\.source\]/m.test(table),
            };
        });
}

/**
 * The public-registry dependencies a lockfile pins. `owner` is the
 * repository's owner path (`github.com/acme`): Go modules under it are the
 * customer's own and never leave. Throws when the file does not parse.
 */
export function lockfilePackages(
    path: string,
    body: string,
    owner?: string,
): Lockfile | undefined {
    const ecosystem = lockfileEcosystem(path);
    if (!ecosystem) return undefined;
    const file = path.split('/').pop() ?? '';
    const packages: Pinned[] = [];
    let skipped = 0;
    const keep = (p: Pinned, publicSource = true) => {
        if (publicSource && valid(p)) packages.push(p);
        else skipped++;
    };
    if (file === 'yarn.lock') {
        // v1: `"name@range", name@range:` then `  version "1.2.3"`;
        // berry: `"name@npm:range":` then `  version: 1.2.3`.
        for (const m of body.matchAll(
            /^"?((?:@[^@/\s"]+\/)?[^@\s"]+)@([^\n]*):\n(?:[ \t][^\n]*\n)*?[ \t]+version:?[ \t]+"?([^"\s]+)"?/gm,
        )) {
            const range = m[2];
            keep(
                { name: m[1], version: m[3] },
                !/(^|[\s,"])(?:[^@\s,"]+@)?(workspace|patch|file|link|portal|exec|git\+|git:|github:|https?:)/.test(
                    range,
                ),
            );
        }
        if (!packages.length && !skipped && body.trim())
            throw Error('yarn.lock');
    } else if (/^requirements/.test(file)) {
        // Another index: every name may be the customer's own package.
        const privateIndex = /^\s*--?(index-url|extra-index-url|i)\b/m.test(
            body,
        );
        for (const line of body.split('\n')) {
            if (/^\s*(-|#|$)/.test(line)) continue;
            const m =
                /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*===?\s*([^\s;#,]+)\s*(?:[;#].*)?$/.exec(
                    line,
                );
            // A range or a URL pins nothing OSV can be asked about.
            if (m)
                keep(
                    {
                        name: m[1].toLowerCase(),
                        version: m[2],
                        direct: true,
                    },
                    !privateIndex,
                );
            else skipped++;
        }
    } else if (file === 'Pipfile.lock') {
        const lock = JSON.parse(body);
        if (!lock || typeof lock !== 'object') throw Error('Pipfile.lock');
        for (const [group, dev] of [
            ['default', false],
            ['develop', true],
        ] as const)
            for (const [name, spec] of Object.entries<any>(lock[group] ?? {})) {
                const version = /^==([^,\s]+)$/.exec(
                    String(spec?.version ?? ''),
                )?.[1];
                keep(
                    {
                        name: name.toLowerCase(),
                        version: version ?? '',
                        ...(dev ? { dev: true as const } : {}),
                    },
                    !!version &&
                        !spec.git &&
                        !spec.path &&
                        !spec.file &&
                        (!spec.index || spec.index === 'pypi'),
                );
            }
    } else if (file === 'go.mod') {
        const lines = [
            ...body.matchAll(/^require\s*\(\s*\n([\s\S]*?)^\)/gm),
        ].flatMap((m) => m[1].split('\n'));
        for (const m of body.matchAll(/^require\s+([^\s(].*)$/gm))
            lines.push(m[1]);
        const replaced = new Set(
            [
                ...body.matchAll(/^\s*(?:replace\s+)?(\S+)(?:\s+v\S+)?\s+=>/gm),
            ].map((m) => m[1]),
        );
        const self = /^module\s+(\S+)/m.exec(body)?.[1]?.toLowerCase();
        // The module's own owner on a public forge: its sibling modules are
        // the customer's too, whatever host the integration reports.
        const forgeOwner =
            /^((?:github\.com|gitlab\.com|bitbucket\.org)\/[^/]+)\//.exec(
                self ?? '',
            )?.[1];
        const mine = (path: string) =>
            [owner?.toLowerCase(), forgeOwner, self].some(
                (prefix) =>
                    !!prefix &&
                    (path.toLowerCase() + '/').startsWith(prefix + '/'),
            );
        for (const line of lines) {
            const m =
                /^\s*([^\s/]+\.[^\s/]+\/\S+)\s+v(\d\S*)(\s*\/\/\s*indirect)?/.exec(
                    line,
                );
            if (!m) continue;
            const own = mine(m[1]) || replaced.has(m[1]);
            keep(
                {
                    name: m[1],
                    version: m[2].replace(/\+incompatible$/, ''),
                    ...(m[3] ? {} : { direct: true as const }),
                },
                !own,
            );
        }
    } else if (file === 'Cargo.lock') {
        for (const t of tomlTables(body)) {
            if (!t.name || !t.version) continue;
            // No source: the workspace's own crates.
            if (!t.source) continue;
            keep(
                { name: t.name, version: t.version },
                /^"registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index"$|^"sparse\+https:\/\/index\.crates\.io\/"$/.test(
                    t.source,
                ),
            );
        }
    } else if (file === 'poetry.lock' || file === 'uv.lock') {
        for (const t of tomlTables(body)) {
            if (!t.name || !t.version) continue;
            const pypi =
                file === 'poetry.lock'
                    ? !t.poetrySource
                    : /registry\s*=\s*"https:\/\/pypi\.org\/simple\/?"/.test(
                          t.source ?? '',
                      );
            // uv lists the project itself as editable or virtual.
            if (file === 'uv.lock' && /editable|virtual/.test(t.source ?? ''))
                continue;
            keep({ name: t.name.toLowerCase(), version: t.version }, pypi);
        }
    } else if (file === 'Gemfile.lock') {
        // Only the GEM section whose remote is rubygems.org.
        for (const section of body.split(/^(?=GEM$)/m)) {
            if (!section.startsWith('GEM')) continue;
            const remotes = [
                ...section.matchAll(/^ {2}remote:\s+(\S+)\s*$/gm),
            ].map((m) => m[1]);
            const publicRemote =
                remotes.length > 0 &&
                remotes.every((r) => /^https:\/\/rubygems\.org\/?$/.test(r));
            const specs = /^\s{2}specs:\n((?:\s{4}.*\n?)*)/m.exec(section);
            for (const m of (specs?.[1] ?? '').matchAll(
                /^ {4}([A-Za-z0-9][\w.-]*) \(([^)\s]+?)(?:-(?:x86|arm|aarch|java|universal|x64)[^)]*)?\)$/gm,
            ))
                keep({ name: m[1], version: m[2] }, publicRemote);
        }
    } else if (file === 'composer.lock') {
        const lock = JSON.parse(body);
        if (!lock || typeof lock !== 'object') throw Error('composer.lock');
        for (const [group, dev] of [
            ['packages', false],
            ['packages-dev', true],
        ] as const)
            for (const p of Array.isArray(lock[group]) ? lock[group] : [])
                if (
                    typeof p?.name === 'string' &&
                    typeof p.version === 'string'
                )
                    keep(
                        {
                            name: p.name,
                            version: p.version.replace(/^v/, ''),
                            ...(dev ? { dev: true as const } : {}),
                        },
                        /^https:\/\/packagist\.org\//.test(
                            String(p['notification-url'] ?? ''),
                        ),
                    );
    }
    return { ecosystem, packages, skipped };
}

/** Language runtimes a repository pins, as the files that pin them say. */
export type Runtime = {
    name: 'node' | 'go';
    /** Exact version, or major.minor when that is all the file pins. */
    version: string;
    path: string;
    line?: number;
};
export const RUNTIME_FILE = /(^|\/)(\.nvmrc|\.node-version|\.tool-versions)$/;

/** The runtime a version file pins; undefined when it pins none exactly. */
export function runtimeOf(path: string, body: string): Runtime[] {
    const file = path.split('/').pop() ?? '';
    const out: Runtime[] = [];
    if (file === '.nvmrc' || file === '.node-version') {
        const v = /^\s*v?(\d+\.\d+\.\d+)\s*$/.exec(body)?.[1];
        if (v) out.push({ name: 'node', version: v, path, line: 1 });
    } else if (file === '.tool-versions') {
        body.split('\n').forEach((line, i) => {
            const m = /^\s*(nodejs|golang)\s+(\d+\.\d+\.\d+)\s*$/.exec(line);
            if (m)
                out.push({
                    name: m[1] === 'nodejs' ? 'node' : 'go',
                    version: m[2],
                    path,
                    line: i + 1,
                });
        });
    } else if (file === 'go.mod') {
        // `toolchain` names the Go that builds it; `go` the minimum.
        const lines = body.split('\n');
        const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
        const t = at(/^toolchain\s+go\d+\.\d+\.\d+\s*$/);
        const g = at(/^go\s+\d+\.\d+\.\d+\s*$/);
        const i = t >= 0 ? t : g;
        if (i >= 0)
            out.push({
                name: 'go',
                version: /(\d+\.\d+\.\d+)/.exec(lines[i])![1],
                path,
                line: i + 1,
            });
    }
    return out;
}

/** A Dockerfile or compose image that pins an exact Node or Go version. */
export function imageRuntime(
    image: string,
    path: string,
    line?: number,
): Runtime | undefined {
    const m =
        /^(?:docker\.io\/)?(?:library\/)?(node|golang):(\d+\.\d+\.\d+)(?:[-@].*)?$/.exec(
            image,
        );
    if (!m) return undefined;
    return {
        name: m[1] === 'node' ? 'node' : 'go',
        version: m[2],
        path,
        ...(line ? { line } : {}),
    };
}

/** A file that declares packages, and the files that pin their versions. */
const MANIFESTS: { manifest: RegExp; lock: RegExp }[] = [
    {
        manifest: /^package\.json$/,
        lock: /^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/,
    },
    {
        manifest: /^(pyproject\.toml|Pipfile|setup\.py)$/,
        lock: /^(poetry\.lock|uv\.lock|Pipfile\.lock|requirements[\w.-]*\.txt)$/,
    },
    { manifest: /^Cargo\.toml$/, lock: /^Cargo\.lock$/ },
    { manifest: /^Gemfile$/, lock: /^Gemfile\.lock$/ },
    { manifest: /^composer\.json$/, lock: /^composer\.lock$/ },
];

/**
 * Manifests whose packages no lockfile pins, in their own folder or one above
 * (a workspace keeps one at its root): nothing of them can be listed or
 * checked. Tests and examples do not count. Shortest path first.
 */
export function manifestsWithoutLock(paths: string[]): string[] {
    const split = (path: string) => {
        const at = path.lastIndexOf('/') + 1;
        return { dir: path.slice(0, at), name: path.slice(at) };
    };
    const files = paths.map((path) => ({ path, ...split(path) }));
    return MANIFESTS.flatMap(({ manifest, lock }) => {
        const locked = new Set(
            files.filter((f) => lock.test(f.name)).map((f) => f.dir),
        );
        return files.filter(({ dir, name, path }) => {
            if (!manifest.test(name) || isNonProductionPath(path)) return false;
            for (let d = dir; ; d = split(d.slice(0, -1)).dir) {
                if (locked.has(d)) return false;
                if (!d) return true;
            }
        });
    })
        .map((f) => f.path)
        .sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/**
 * Whether a manifest declares a package: a package.json with only scripts, or
 * a pyproject.toml with only linter settings, needs no lockfile. One that
 * cannot be parsed counts, so it is never passed over in silence.
 */
export function declaresPackages(path: string, body: string): boolean {
    const file = path.split('/').pop() ?? '';
    if (file === 'package.json' || file === 'composer.json') {
        try {
            const json = JSON.parse(body);
            return [
                'dependencies',
                'devDependencies',
                'optionalDependencies',
                'require',
                'require-dev',
            ].some((key) =>
                Object.keys(json[key] ?? {}).some(
                    // PHP itself and its extensions are not packages.
                    (name) =>
                        file === 'package.json' || !/^(php$|ext-)/.test(name),
                ),
            );
        } catch {
            return true;
        }
    }
    if (file === 'pyproject.toml')
        return /^\s*dependencies\s*=\s*\[(?!\s*\])|^\[(tool\.poetry\.(.+\.)?dependencies|project\.optional-dependencies|dependency-groups)\]/m.test(
            body,
        );
    if (file === 'setup.py')
        return /\b(install_requires|extras_require)\b/.test(
            // A docstring or a comment that names them declares nothing.
            // A `#` inside a string (`url="…#egg"`) opens no comment.
            body.replace(
                /"""[\s\S]*?"""|'''[\s\S]*?'''|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|#.*$/gm,
                '$1',
            ),
        );
    if (file === 'Pipfile') return /^\[(dev-)?packages\]/m.test(body);
    if (file === 'Cargo.toml')
        return /^\[(.+\.)?(dev-|build-)?dependencies(\..+)?\]/m.test(body);
    if (file === 'Gemfile') return /^\s*(gem|gemspec)\b/m.test(body);
    return true;
}
