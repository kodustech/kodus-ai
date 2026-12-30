import { z } from 'zod';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import { ADVISORY_ID } from '../domain/advisory-details';
import type { Source } from '../domain/application-report';

/** Packages with advisories looked up per scan, and Go advisories read for their functions. */
export const REACH_PACKAGES = 30;
export const REACH_ADVISORIES = 20;
export const REACH_DEADLINE_MS = 60_000;
// oxlint-disable-next-line no-control-regex -- strip C0 controls from repository paths
const CONTROLS = /[\x00-\x1f\x7f]/g;
// oxlint-disable-next-line no-control-regex -- a path with controls is skipped
const HAS_CONTROLS = /[\x00-\x1f\x7f]/;

const NPM_NAME = /^(@[a-z0-9~][\w.~-]*\/)?[a-z0-9~][\w.~-]*$/i;
const GO_PATH = /^[A-Za-z0-9][\w.~/-]*$/;
const CRATE = /^[A-Za-z0-9][\w-]*$/;
const PYPI = /^[A-Za-z0-9][\w.-]*$/;
const SYMBOL = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)?$/;

const JS_FILES = [
    '*.js',
    '*.jsx',
    '*.mjs',
    '*.cjs',
    '*.ts',
    '*.tsx',
    '*.mts',
    '*.cts',
    '*.vue',
    '*.svelte',
    '*.astro',
];

type Sandbox = Pick<SandboxInstance, 'run' | 'repoDir'>;
type Place = { file: string; line: number };
/** What one search needs: fixed strings or extended regexes, in which files. */
type Search = { patterns: string[]; regex?: true; files: string[] };

/**
 * How the code imports a package, per ecosystem, and whether a search that
 * finds nothing means "never imported": only where the import names the
 * package exactly (npm, Go). A PyPI distribution can be imported under
 * another name (PyYAML is `yaml`), so there only a match counts.
 */
export function importSearch(
    name: string,
    ecosystem: string,
): { search: Search; exact: boolean } | undefined {
    if (ecosystem === 'npm' && NPM_NAME.test(name))
        return {
            search: {
                patterns: [
                    "'" + name + "'",
                    '"' + name + '"',
                    '`' + name + '`',
                ].flatMap((q) => [q, q.slice(0, -1) + '/']),
                files: JS_FILES,
            },
            exact: true,
        };
    if (ecosystem === 'Go' && GO_PATH.test(name) && !name.includes('..'))
        return {
            search: {
                patterns: ['"', '`'].flatMap((q) => [
                    q + name + q,
                    q + name + '/',
                ]),
                files: ['*.go'],
            },
            exact: true,
        };
    if (ecosystem === 'crates.io' && CRATE.test(name)) {
        const crate = name.replace(/-/g, '_');
        return {
            search: {
                patterns: [
                    '(^|[^A-Za-z0-9_:])' + crate + '::',
                    '(use|crate)[[:space:]]+' + crate + '([;[:space:]]|$)',
                ],
                regex: true,
                files: ['*.rs'],
            },
            // A crate's library name can differ (md-5 is `md5`), and
            // Cargo.toml can rename it: only a match counts.
            exact: false,
        };
    }
    if (ecosystem === 'PyPI' && PYPI.test(name)) {
        const module = name.toLowerCase().replace(/[-.]/g, '_');
        return {
            search: {
                patterns: [
                    '^[[:space:]]*(import|from)[[:space:]]+' +
                        module +
                        '([.,[:space:]]|$)',
                ],
                regex: true,
                files: ['*.py'],
            },
            exact: false,
        };
    }
    return undefined;
}

/** The first place a search matches, or undefined; throws when git fails. */
async function firstPlace(
    sandbox: Sandbox,
    search: Search,
    signal?: AbortSignal,
    only?: string[],
): Promise<Place | undefined> {
    const result = await sandbox.run(
        'git -C ' +
            shSingleQuote(sandbox.repoDir) +
            ' grep -n -I --max-count=1 ' +
            (search.regex ? '-E ' : '-F ') +
            search.patterns.map((p) => '-e ' + shSingleQuote(p)).join(' ') +
            ' -- ' +
            (only ?? search.files)
                .map((f) => shSingleQuote((only ? ':(literal)' : '') + f))
                .join(' ') +
            ' | head -n 1',
        { timeoutMs: 10_000, signal },
    );
    // git grep exits 1 when nothing matches; through the pipe, head's status
    // is what comes back, so an error shows as empty output plus stderr.
    if (result.stderr?.trim()) throw new Error('git grep failed');
    const m = /^([^:]{1,300}):(\d{1,7}):/.exec(result.stdout ?? '');
    return m
        ? { file: m[1].replace(CONTROLS, ' '), line: Number(m[2]) }
        : undefined;
}

const MAX_MATCHING_FILES = 50;

/** Files (at most MAX_MATCHING_FILES) that match a search: where to look for functions. */
async function filesMatching(
    sandbox: Sandbox,
    search: Search,
    signal?: AbortSignal,
): Promise<string[]> {
    const result = await sandbox.run(
        'git -C ' +
            shSingleQuote(sandbox.repoDir) +
            ' grep -l -I -F ' +
            search.patterns.map((p) => '-e ' + shSingleQuote(p)).join(' ') +
            ' -- ' +
            search.files.map(shSingleQuote).join(' ') +
            ' | head -n ' +
            MAX_MATCHING_FILES,
        { timeoutMs: 10_000, signal },
    );
    return (result.stdout ?? '')
        .split('\n')
        .filter((f) => f && f.length <= 300 && !HAS_CONTROLS.test(f));
}

const goAffected = z.object({
    affected: z
        .array(
            z
                .object({
                    package: z
                        .object({ name: z.string(), ecosystem: z.string() })
                        .passthrough()
                        .optional(),
                    ecosystem_specific: z
                        .object({
                            imports: z
                                .array(
                                    z
                                        .object({
                                            path: z.string().max(200),
                                            symbols: z
                                                .array(z.string().max(120))
                                                .max(200)
                                                .optional(),
                                        })
                                        .passthrough(),
                                )
                                .max(50)
                                .optional(),
                        })
                        .passthrough()
                        .nullish(),
                })
                .passthrough(),
        )
        .max(200),
});

/**
 * The Go packages and functions an advisory lists for a module, as OSV
 * publishes them. Undefined when the advisory lists none or does not load:
 * then only the module's import is looked for.
 */
export async function goImports(
    ids: string[],
    module: string,
    signal: AbortSignal,
    request = fetch,
): Promise<{ path: string; symbols: string[] }[] | undefined> {
    const out: { path: string; symbols: string[] }[] = [];
    for (const id of ids) {
        if (!ADVISORY_ID.test(id)) return undefined;
        const response = await request(
            'https://api.osv.dev/v1/vulns/' + encodeURIComponent(id),
            { signal, redirect: 'error' },
        );
        if (!response.ok) return undefined;
        const parsed = goAffected.safeParse(await response.json());
        if (!parsed.success) return undefined;
        const imports = parsed.data.affected
            .filter(
                (a) =>
                    a.package?.ecosystem === 'Go' && a.package.name === module,
            )
            .flatMap((a) => a.ecosystem_specific?.imports ?? []);
        // One advisory without its packages: the whole module is the lead.
        if (!imports.length) return undefined;
        for (const i of imports)
            out.push({
                path: i.path,
                symbols: (i.symbols ?? []).filter((s) => SYMBOL.test(s)),
            });
    }
    return out.length ? out : undefined;
}

/**
 * Where the scanned repository's code uses each package with advisories,
 * read from the checkout while it is at hand: deterministic, read-only,
 * capped. Only the repository the scan checked on OSV (its owner agreed to
 * Dependency alerts), and only then are Go advisories read again for the
 * functions they name. A failed search leaves the package as it was: not
 * looked up, never "unused".
 */
export async function packageReach(
    sandbox: Sandbox,
    source: Source | undefined,
    signal?: AbortSignal,
    request = fetch,
    /** The whole step: it runs before the engine, inside the job's time. */
    deadlineMs = REACH_DEADLINE_MS,
): Promise<void> {
    if (!source?.advisoriesChecked) return;
    const deadline = AbortSignal.timeout(deadlineMs);
    const step = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const flagged = source.packages
        .filter((p) => p.advisories.length)
        .sort(
            (a, b) =>
                Number(b.parent === 'root') - Number(a.parent === 'root') ||
                Number(!!a.dev) - Number(!!b.dev),
        )
        .slice(0, REACH_PACKAGES);
    let advisoryBudget = REACH_ADVISORIES;
    for (const pkg of flagged) {
        signal?.throwIfAborted();
        if (step.aborted) break;
        const ecosystem = pkg.ecosystem ?? 'npm';
        const how = importSearch(pkg.name, ecosystem);
        if (!how) continue;
        const direct = pkg.parent === 'root';
        try {
            if (ecosystem === 'Go') {
                // Every advisory of the package, or none: an unread one may
                // name another of the module's packages.
                const ids = pkg.advisories;
                let imports: { path: string; symbols: string[] }[] | undefined;
                if (advisoryBudget >= ids.length) {
                    advisoryBudget -= ids.length;
                    imports = await goImports(
                        ids,
                        pkg.name,
                        step,
                        request,
                    ).catch(() => {
                        signal?.throwIfAborted();
                        return undefined;
                    });
                }
                const paths = imports
                    ?.map((i) => i.path)
                    .filter((p) => GO_PATH.test(p) && !p.includes('..'));
                // A path that cannot be searched may be the one imported: then
                // only the module is looked for, and nothing is ruled out.
                if (imports && paths?.length === imports.length) {
                    const search: Search = {
                        patterns: [...new Set(paths)].flatMap((p) => [
                            '"' + p + '"',
                            '`' + p + '`',
                        ]),
                        files: ['*.go'],
                    };
                    const place = await firstPlace(sandbox, search, step);
                    if (!place) {
                        // Another package of the module may be imported: not unused.
                        const module = await firstPlace(
                            sandbox,
                            how.search,
                            step,
                        );
                        if (module)
                            pkg.reach = {
                                status: 'imported',
                                ...module,
                                affectedNotImported: true,
                            };
                        else if (direct) pkg.reach = { status: 'unused' };
                        continue;
                    }
                    // Exported functions only: the others are reached through them.
                    const listed = [
                        ...new Set(
                            imports
                                .flatMap((i) => i.symbols)
                                .map((s) => s.split('.').pop()!)
                                .filter((s) => /^[A-Z]/.test(s)),
                        ),
                    ];
                    const names = listed.slice(0, 40);
                    if (!names.length) {
                        pkg.reach = { status: 'imported', ...place };
                        continue;
                    }
                    const files = await filesMatching(sandbox, search, step);
                    const called = files.length
                        ? await firstPlace(
                              sandbox,
                              {
                                  patterns: names.map((n) => '.' + n + '('),
                                  files: [],
                              },
                              step,
                              files,
                          )
                        : undefined;
                    if (called) {
                        const text = await sandbox
                            .run(
                                'git -C ' +
                                    shSingleQuote(sandbox.repoDir) +
                                    ' grep -h -o -F ' +
                                    names
                                        .map(
                                            (n) =>
                                                '-e ' +
                                                shSingleQuote('.' + n + '('),
                                        )
                                        .join(' ') +
                                    ' -- ' +
                                    files
                                        .map((f) =>
                                            shSingleQuote(':(literal)' + f),
                                        )
                                        .join(' ') +
                                    ' | sort -u | head -n 10',
                                { timeoutMs: 10_000, signal: step },
                            )
                            .catch(() => ({ stdout: '' }));
                        // Only names this read saw: none rather than a guess.
                        const functions = (text.stdout ?? '')
                            .split('\n')
                            .map((t) => t.slice(1, -1))
                            .filter((n) => names.includes(n));
                        pkg.reach = { status: 'called', ...called, functions };
                    } else {
                        // A dot import, a function passed as a value or a call
                        // from another file does not read `.Name(`: "not seen"
                        // needs every name absent from all of the Go code.
                        const searched =
                            files.length > 0 &&
                            files.length < MAX_MATCHING_FILES &&
                            names.length === listed.length;
                        const named =
                            searched &&
                            (await firstPlace(
                                sandbox,
                                { patterns: names, files: ['*.go'] },
                                step,
                            ));
                        pkg.reach = {
                            status: 'imported',
                            ...place,
                            ...(searched &&
                                !named && { functionsNotSeen: true as const }),
                        };
                    }
                    continue;
                }
            }
            const place = await firstPlace(sandbox, how.search, step);
            if (place) pkg.reach = { status: 'imported', ...place };
            else if (direct && how.exact) pkg.reach = { status: 'unused' };
        } catch {
            // The job's own stop ends the scan; the step's deadline only this step.
            signal?.throwIfAborted();
            if (step.aborted) break;
        }
    }
}
