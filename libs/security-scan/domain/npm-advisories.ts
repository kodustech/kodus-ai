import { z } from 'zod';
import type { Source } from './application-report';
import { actionAdvisories } from './github-actions';
import { GITHUB_ACTIONS, type Ecosystem } from './lockfiles';
import {
    ADVISORY_ID,
    packageKey,
    DETAILS_PER_CHECK,
    advisoryDetail,
    type AdvisoryDetail,
} from './advisory-details';

export type PackageNotices = {
    name: string;
    version: string;
    /** Absent: npm. `stdlib` in Go is the Go toolchain itself. */
    ecosystem?: Ecosystem;
    ids: string[];
    /** A dependency the repository declares itself, not one pulled in by another. */
    direct?: true;
    /** Every place it is used is a development dependency (tests, build tools). */
    dev?: true;
    /** Packages that pull it in, when it is not direct: what to upgrade instead. */
    via?: string[];
    /** Workflow lines that use it, for an action: `path:line`, a few. */
    places?: string[];
};
export type AdvisorySnapshot = {
    packages: PackageNotices[];
    partial: boolean;
};
const batchResponse = z.object({
    results: z.array(
        z
            .object({
                vulns: z
                    .array(
                        z.object({
                            id: z
                                .string()
                                .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
                            modified: z
                                .string()
                                .max(64)
                                .optional()
                                .catch(undefined),
                        }),
                    )
                    .optional(),
                next_page_token: z.string().max(4096).optional(),
            })
            .strict(),
    ),
});

const NAMES: Record<Ecosystem, RegExp> = {
    'npm': /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]{0,159}$/,
    'PyPI': /^[a-z0-9][a-z0-9._-]{0,159}$/,
    'Go': /^(stdlib|[a-z0-9.-]+\.[a-z]{2,}(\/[\w.~-]+){1,8})$/i,
    'crates.io': /^[A-Za-z0-9][\w-]{0,63}$/,
    'RubyGems': /^[A-Za-z0-9][\w.-]{0,127}$/,
    'Packagist': /^[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*$/,
    'GitHub Actions': /^[\w.-]+\/[\w.-]+$/,
};
const VERSIONS: Record<Ecosystem, RegExp> = {
    'npm': /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i,
    'Go': /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i,
    'crates.io': /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i,
    'PyPI': /^\d+(\.\d+)*([a-z0-9.+!-]*)$/i,
    'RubyGems': /^\d+(\.\d+)*(\.[a-z0-9]+)*$/i,
    'Packagist': /^\d+(\.\d+)*(-[a-z0-9.]+)?$/i,
    'GitHub Actions': /^\d+(\.\d+){0,2}$/,
};

/** One query of a batch. No version: every advisory of the package. */
type Query = { name: string; ecosystem: Ecosystem; version?: string };

/** The advisory IDs of each query, in order, with every page read. */
async function queryIds(
    queries: Query[],
    signal: AbortSignal,
    request: typeof fetch,
    revisions?: Map<string, string>,
): Promise<string[][]> {
    const ids: string[][] = queries.map(() => []);
    for (let start = 0; start < queries.length; start += 200) {
        let pending = queries
            .slice(start, start + 200)
            .map((query, i) => ({ query, at: start + i, token: '' }));
        for (let page = 0; pending.length; page++) {
            if (page >= 10) throw new Error('OSV page limit reached');
            const response = await request(
                'https://api.osv.dev/v1/querybatch',
                {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    signal,
                    redirect: 'error',
                    body: JSON.stringify({
                        queries: pending.map(({ query, token }) => ({
                            package: {
                                name: query.name,
                                ecosystem: query.ecosystem,
                            },
                            ...(query.version !== undefined && {
                                version: query.version,
                            }),
                            ...(token && { page_token: token }),
                        })),
                    }),
                },
            );
            if (!response.ok) throw new Error('OSV unavailable');
            const { results } = batchResponse.parse(await response.json());
            if (results.length !== pending.length)
                throw new Error('Incomplete OSV batch');
            pending = results.flatMap((row, index) => {
                const { query, at } = pending[index];
                for (const v of row.vulns ?? []) {
                    ids[at].push(v.id);
                    if (v.modified) revisions?.set(v.id, v.modified);
                }
                return row.next_page_token
                    ? [{ query, at, token: row.next_page_token }]
                    : [];
            });
        }
    }
    return ids;
}

/** The actions the workflows use, with the advisories that cover each version. */
async function actionNotices(
    source: Source,
    signal: AbortSignal,
    request: typeof fetch,
    revisions?: Map<string, string>,
): Promise<AdvisorySnapshot> {
    const notices = new Map<string, PackageNotices & { places: string[] }>();
    let partial = false;
    for (const { name, version, path, line } of source.actions ?? []) {
        if (
            !NAMES[GITHUB_ACTIONS].test(name) ||
            !VERSIONS[GITHUB_ACTIONS].test(version)
        ) {
            partial = true;
            continue;
        }
        const key = packageKey(name, GITHUB_ACTIONS) + '@' + version;
        const notice = notices.get(key) ?? {
            name,
            version,
            ecosystem: GITHUB_ACTIONS,
            ids: [],
            direct: true as const,
            places: [],
        };
        if (notice.places.length < 5) notice.places.push(path + ':' + line);
        notices.set(key, notice);
    }
    const packages = [...notices.values()];
    const found = await actionAdvisories(
        packages,
        (names) =>
            queryIds(
                names.map((name) => ({ name, ecosystem: GITHUB_ACTIONS })),
                signal,
                request,
                revisions,
            ),
        async (id) => {
            const response = await request(
                'https://api.osv.dev/v1/vulns/' + encodeURIComponent(id),
                { signal, redirect: 'error' },
            );
            if (!response.ok) throw new Error('OSV unavailable');
            return response.json();
        },
    );
    for (const p of packages)
        p.ids = found.ids.get(p.name + '@' + p.version) ?? [];
    return { packages, partial: partial || found.partial };
}

// A query contains only a pinned package of a public registry, its
// ecosystem and version, never a path, parent, registry URL, source file,
// organization or repository name: lockfiles.ts drops the customer's own
// modules and private sources before they get here. `revisions` is filled
// with when OSV last changed each advisory listed.
export async function publishedAdvisories(
    source: Source,
    signal: AbortSignal,
    request = fetch,
    revisions?: Map<string, string>,
): Promise<AdvisorySnapshot> {
    const versions = new Map<string, PackageNotices>();
    let partial = source.partial;
    const entries = [
        ...source.packages,
        // The Go toolchain a repository pins is the `stdlib` package to OSV.
        ...(source.runtimes ?? [])
            .filter((r) => r.name === 'go')
            .map((r) => ({
                name: 'stdlib',
                version: r.version,
                ecosystem: 'Go' as const,
                parent: 'root',
                dev: undefined,
            })),
    ];
    for (const { name, version, ecosystem } of entries) {
        const kind = ecosystem ?? 'npm';
        if (
            !NAMES[kind]?.test(name) ||
            name.length > 160 ||
            version.length > 128 ||
            !VERSIONS[kind].test(version)
        ) {
            partial = true;
            continue;
        }
        versions.set(packageKey(name, ecosystem) + '@' + version, {
            name,
            version,
            ...(ecosystem && ecosystem !== 'npm' ? { ecosystem } : {}),
            ids: [],
        });
    }
    // Where each version is used: declared directly, only in development,
    // or pulled in by which packages.
    const useKey = (p: { name: string; version: string; ecosystem?: string }) =>
        JSON.stringify([p.ecosystem ?? 'npm', p.name, p.version]);
    const usesOf = Map.groupBy(entries, useKey);
    for (const pkg of versions.values()) {
        const uses = usesOf.get(useKey(pkg)) ?? [];
        if (uses.some((p) => p.parent === 'root')) pkg.direct = true;
        // Other lockfiles do not say what pulls a package in.
        else if (!pkg.ecosystem) {
            const via = [
                ...new Set(uses.map((p) => p.parent.replace(/@[^@]*$/, ''))),
            ]
                .filter((v) => /^(?:@[\w.-]+\/)?[\w.-]{1,160}$/.test(v))
                .slice(0, 3);
            if (via.length) pkg.via = via;
        }
        if (uses.length && uses.every((p) => p.dev)) pkg.dev = true;
    }
    const packages = [...versions.values()];
    const [found, actions] = await Promise.all([
        queryIds(
            packages.map((pkg) => ({
                name: pkg.name,
                ecosystem: pkg.ecosystem ?? 'npm',
                version: pkg.version,
            })),
            signal,
            request,
            revisions,
        ),
        actionNotices(source, signal, request, revisions),
    ]);
    packages.forEach((pkg, i) => pkg.ids.push(...found[i]));
    for (const pkg of packages) pkg.ids = [...new Set(pkg.ids)].sort();
    return {
        packages: [...packages, ...actions.packages],
        partial: partial || actions.partial,
    };
}

export function newAdvisoryIds(
    previous: PackageNotices[] | undefined,
    current: PackageNotices[],
) {
    // The first successful sync establishes a baseline. One bulletin can
    // cover several versions of the same dependency.
    if (!previous) return [];
    const before = new Set(previous.flatMap((p) => p.ids));
    // Ecosystems added later get a baseline of their own, not a burst of
    // alerts for advisories that are years old.
    const seen = new Set(previous.map((p) => p.ecosystem ?? 'npm'));
    if (previous.length)
        current = current.filter((p) => seen.has(p.ecosystem ?? 'npm'));
    return [
        ...new Set(
            current.flatMap((p) => p.ids).filter((id) => !before.has(id)),
        ),
    ].sort();
}

/**
 * Details of the advisories not known yet, at most DETAILS_PER_CHECK per
 * call: one GET per advisory ID, which carries nothing from the repository.
 * A withdrawn advisory comes back as `withdrawn`; one that failed to load is
 * left out, to be asked again next time.
 */
export async function advisoryDetails(
    ids: string[],
    packages: ReadonlySet<string>,
    signal: AbortSignal,
    request = fetch,
): Promise<{ details: AdvisoryDetail[]; withdrawn: string[]; more: boolean }> {
    const wanted = ids.filter((id) => ADVISORY_ID.test(id));
    const batch = wanted.slice(0, DETAILS_PER_CHECK);
    const details: AdvisoryDetail[] = [];
    const withdrawn: string[] = [];
    let failed = false;
    for (let i = 0; i < batch.length; i += 5)
        await Promise.all(
            batch.slice(i, i + 5).map(async (id) => {
                try {
                    const response = await request(
                        'https://api.osv.dev/v1/vulns/' +
                            encodeURIComponent(id),
                        { signal, redirect: 'error' },
                    );
                    if (!response.ok) throw new Error('OSV unavailable');
                    const body = await response.json();
                    // Withdrawn only when OSV says so for this ID; any other
                    // answer that does not parse is asked again next time.
                    if (body?.id === id && typeof body.withdrawn === 'string') {
                        withdrawn.push(id);
                        return;
                    }
                    const detail = advisoryDetail(body, packages);
                    if (detail?.id !== id) throw new Error('Invalid advisory');
                    details.push(detail);
                } catch {
                    failed = true;
                }
            }),
        );
    return {
        details,
        withdrawn,
        more: failed || wanted.length > batch.length,
    };
}
