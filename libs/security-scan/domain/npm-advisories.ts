import { z } from 'zod';
import type { Source } from './application-report';

export type PackageNotices = { name: string; version: string; ids: string[] };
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
                        }),
                    )
                    .optional(),
                next_page_token: z.string().max(4096).optional(),
            })
            .strict(),
    ),
});

// A query contains only a pinned npm package and version, never a path,
// parent, registry URL, source file, organization or repository name.
export async function publishedAdvisories(
    source: Source,
    signal: AbortSignal,
    request = fetch,
): Promise<AdvisorySnapshot> {
    const versions = new Map<string, PackageNotices>();
    let partial = source.partial;
    for (const { name, version } of source.packages) {
        if (
            !/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]{0,159}$/.test(name) ||
            name.length > 160 ||
            version.length > 128 ||
            !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i.test(version)
        ) {
            partial = true;
            continue;
        }
        versions.set(name + '@' + version, { name, version, ids: [] });
    }
    const packages = [...versions.values()];
    for (let start = 0; start < packages.length; start += 200) {
        let pending = packages
            .slice(start, start + 200)
            .map((pkg) => ({ pkg, token: '' }));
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
                        queries: pending.map(({ pkg, token }) => ({
                            package: { name: pkg.name, ecosystem: 'npm' },
                            version: pkg.version,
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
                const { pkg } = pending[index];
                pkg.ids.push(...(row.vulns ?? []).map((v) => v.id));
                return row.next_page_token
                    ? [{ pkg, token: row.next_page_token }]
                    : [];
            });
        }
    }
    for (const pkg of packages) pkg.ids = [...new Set(pkg.ids)].sort();
    return { packages, partial };
}

export function newAdvisoryIds(
    previous: PackageNotices[] | undefined,
    current: PackageNotices[],
) {
    // The first successful sync establishes a baseline. One bulletin can
    // cover several versions of the same dependency.
    if (!previous) return [];
    const before = new Set(previous.flatMap((p) => p.ids));
    return [
        ...new Set(
            current.flatMap((p) => p.ids).filter((id) => !before.has(id)),
        ),
    ].sort();
}
