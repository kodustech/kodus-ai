import { z } from 'zod';
import { compareVersions } from './advisory-details';
import type { Runtime } from './lockfiles';
import { promptPath } from './prompt-path';

/**
 * Node.js itself is not an OSV package: its security releases are flagged
 * in the project's own release index, and its end-of-life dates in the
 * release schedule. Both are public files; asking for them sends nothing
 * from the repository.
 */
export const NODE_INDEX = 'https://nodejs.org/dist/index.json';
export const NODE_SCHEDULE =
    'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json';

export const nodeIndex = z
    .array(
        z
            .object({
                version: z.string().max(40),
                security: z.boolean().optional(),
            })
            .passthrough(),
    )
    .max(5000);
export const nodeSchedule = z
    .record(
        z.string().max(16),
        z.object({ end: z.string().max(16).optional() }).passthrough(),
    )
    .refine((r) => Object.keys(r).length <= 200);

export type NodeReleases = {
    index: z.infer<typeof nodeIndex>;
    schedule: z.infer<typeof nodeSchedule>;
};

/** One pinned runtime that needs an upgrade, in Kodus's words only. */
export type RuntimeAlert = {
    name: 'node';
    version: string;
    path: string;
    line?: number;
    urgency: 'now' | 'soon';
    /** Security releases of the same major line published after it. */
    securityReleases: number;
    /** The latest release of the same major line. */
    upgradeTo?: string;
    /** Day its major line stopped getting security fixes. */
    endOfLife?: string;
};

const STABLE = /^v(\d+)\.\d+\.\d+$/;

/** What each pinned Node version is missing, most urgent first. */
export function nodeAlerts(
    runtimes: Runtime[],
    releases: NodeReleases,
    today: Date,
): RuntimeAlert[] {
    const alerts: RuntimeAlert[] = [];
    const seen = new Set<string>();
    for (const r of runtimes) {
        if (r.name !== 'node' || seen.has(r.version)) continue;
        seen.add(r.version);
        const major = /^(\d+)\./.exec(r.version)?.[1];
        if (!major) continue;
        const line = releases.index.filter(
            (x) => STABLE.exec(x.version)?.[1] === major,
        );
        const newer = line.filter(
            (x) => (compareVersions(x.version.slice(1), r.version) ?? 0) > 0,
        );
        const latest = line
            .map((x) => x.version.slice(1))
            .reduce<string | undefined>(
                (max, v) =>
                    !max || (compareVersions(v, max) ?? 0) > 0 ? v : max,
                undefined,
            );
        const end = releases.schedule['v' + major]?.end;
        const endOfLife =
            end && /^\d{4}-\d{2}-\d{2}$/.test(end) && new Date(end) < today
                ? end
                : undefined;
        const securityReleases = newer.filter((x) => x.security).length;
        if (!securityReleases && !endOfLife) continue;
        alerts.push({
            name: 'node',
            version: r.version,
            path: r.path,
            ...(r.line ? { line: r.line } : {}),
            urgency: securityReleases || endOfLife ? 'now' : 'soon',
            securityReleases,
            ...(latest && newer.length ? { upgradeTo: latest } : {}),
            ...(endOfLife ? { endOfLife } : {}),
        });
    }
    return alerts.slice(0, 10);
}

/** The prompt lines for the runtimes, in our own words. */
export function runtimePromptLines(alerts: RuntimeAlert[]): string[] {
    return alerts.map(
        (a) =>
            '- Node.js ' +
            a.version +
            ' (' +
            promptPath(a.path, 'a file whose name is left out') +
            (a.line ? ':' + a.line : '') +
            '): ' +
            (a.endOfLife
                ? 'its major line stopped getting security fixes on ' +
                  a.endOfLife +
                  ': move to a supported LTS major'
                : 'upgrade to ' +
                  a.upgradeTo +
                  ', the latest of its line (' +
                  a.securityReleases +
                  ' security releases since)') +
            '. Change every place that pins it: version files, Dockerfiles and CI.',
    );
}
