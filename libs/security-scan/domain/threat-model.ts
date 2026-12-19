import { z } from 'zod';
import type { ScanUnit } from './security-scan.types';
import type {
    SurfaceHit,
    SurfaceMap,
    VulnClass,
} from './surface/surface.types';

/**
 * A repository's threat model: the areas a scan's pattern map found (entry
 * points, auth checks, dangerous operations) and what the team says about
 * them. The team picks from fixed lists; only Kodus's own sentences built
 * from those picks reach the agents (`teamFacts`). A team's note is for
 * people and never leaves the page. A mark raises where the scan looks
 * first; it never lowers a severity, drops a finding or hides a file:
 * that is an accepted risk, with a review date.
 */
export const EXPOSURES = ['public', 'internal', 'unknown'] as const;
export const ASSETS = [
    'credentials',
    'payment',
    'personal',
    'health',
    'secrets',
    'business',
] as const;
export const CRITICALITIES = ['high', 'medium', 'low'] as const;
export type Exposure = (typeof EXPOSURES)[number];
export type Asset = (typeof ASSETS)[number];
export type Criticality = (typeof CRITICALITIES)[number];

/** Areas kept per repository, found and marked together. */
export const MAX_AREAS = 300;
/** Files of the team's high areas a plan takes in beyond the planner's pick. */
export const TEAM_FILES_ADDED = 10;

/** What the last scan's pattern map saw in one file. */
export type SeenArea = {
    path: string;
    entryPoints: number;
    authChecks: number;
    sinks: number;
    classes: VulnClass[];
    frameworks: string[];
};
export type TeamMark = {
    exposure?: Exposure;
    assets?: Asset[];
    criticality?: Criticality;
    /** For people: shown on the page, never sent to an agent. */
    note?: string;
};
export type ThreatArea = {
    /** A file, or a folder ending in `/`. */
    path: string;
    seen?: Omit<SeenArea, 'path'> & { at: string };
    /** The last complete map did not see it: kept, never dropped silently. */
    notSeen?: true;
    team?: TeamMark & { by?: string; at: string };
};

// A repository path: relative, no parent steps, no control characters.
// oxlint-disable-next-line no-control-regex -- reject control characters
const PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\x00-\x1f\x7f\\]{1,200}$/;
export const teamMarkInput = z
    .object({
        path: z.string().trim().regex(PATH),
        exposure: z.enum(EXPOSURES).optional(),
        assets: z.array(z.enum(ASSETS)).max(ASSETS.length).optional(),
        criticality: z.enum(CRITICALITIES).optional(),
        note: z.string().trim().max(300).optional(),
    })
    .strict();

/** Whether an area covers a file: the file itself, or a folder holding it. */
export const covers = (path: string, file: string) =>
    path.endsWith('/') ? file.startsWith(path) : path === file;

/**
 * The draft the pattern map gives: files with an entry point or a dangerous
 * operation, most exposed first. No model text: the planner's reasons stay
 * out, so nothing a model wrote comes back to the agents through the team.
 */
export function seenAreas(
    surface: Pick<SurfaceMap, 'files' | 'hits'>,
): SeenArea[] {
    const frameworks = new Map<string, Set<string>>();
    for (const hit of surface.hits as SurfaceHit[])
        if (hit.framework)
            frameworks.set(
                hit.file,
                (frameworks.get(hit.file) ?? new Set()).add(hit.framework),
            );
    return Object.entries(surface.files)
        .filter(([, f]) => f.entryPoints > 0 || f.sinks > 0)
        .map(([path, f]) => ({
            path,
            entryPoints: f.entryPoints,
            authChecks: f.authChecks,
            sinks: f.sinks,
            classes: [...f.classes],
            frameworks: [...(frameworks.get(path) ?? [])].slice(0, 5),
        }))
        .filter((a) => PATH.test(a.path))
        .sort(
            (a, b) =>
                b.entryPoints - a.entryPoints ||
                b.sinks - a.sinks ||
                a.path.localeCompare(b.path),
        )
        .slice(0, MAX_AREAS);
}

const assetWords: Record<Asset, string> = {
    credentials: 'user credentials',
    payment: 'payment data',
    personal: 'personal data',
    health: 'health data',
    secrets: 'secrets or keys',
    business: 'business-critical operations',
};
const exposureWords: Record<Exposure, string | undefined> = {
    public: 'reachable from the internet',
    internal: 'meant to be reachable only from inside the network',
    unknown: undefined,
};

/** The team's marks on one area, in Kodus's words. Empty when it says nothing. */
export function teamSentence(area: { path: string; team?: TeamMark }) {
    const t = area.team;
    if (!t) return undefined;
    const parts = [
        t.exposure && exposureWords[t.exposure],
        t.assets?.length &&
            'handling ' + t.assets.map((a) => assetWords[a]).join(', '),
        t.criticality && t.criticality + ' business criticality',
    ].filter((p): p is string => !!p);
    if (!parts.length) return undefined;
    return `The team marks ${area.path} as ${parts.join('; ')}.`;
}

/**
 * Per file, the team's marks that cover it, in Kodus's words, for the
 * lenses and the verifier that read the file. The paths come from the
 * team's checked input; the note never does.
 */
export function teamFacts(
    areas: ThreatArea[],
    files: Iterable<string>,
): Map<string, string[]> {
    const marked = areas.filter((a) => teamSentence(a));
    const out = new Map<string, string[]>();
    if (!marked.length) return out;
    for (const file of files) {
        const facts = marked
            .filter((a) => covers(a.path, file))
            // The file's own mark before its folders'.
            .sort((a, b) => b.path.length - a.path.length)
            .slice(0, 3)
            .map((a) => teamSentence(a)!);
        if (facts.length) out.set(file, facts);
    }
    return out;
}

/** How much a team's marks raise an area in the plan; never lower. */
export function teamWeight(team?: TeamMark): number {
    if (!team) return 0;
    let weight = 0;
    if (team.criticality === 'high') weight += 60;
    else if (team.criticality === 'medium') weight += 25;
    if (team.exposure === 'public') weight += 30;
    if (team.assets?.length) weight += 30;
    return weight;
}

/**
 * The plan with the team's marked areas first: their weight on top of the
 * planner's priority, highest first. Files of a high area the plan left out
 * that the map tied to some class come in, up to TEAM_FILES_ADDED, as
 * revisits for those classes. Nothing leaves the plan.
 */
export function teamRevisits(
    areas: ThreatArea[],
    units: ScanUnit[],
    surface: Pick<SurfaceMap, 'files'>,
): Array<{ filePath: string; vulnerabilityClass: VulnClass }> {
    const planned = new Set(units.map((u) => u.file));
    const high = areas.filter(
        (a) => a.team?.criticality === 'high' || teamWeight(a.team) >= 60,
    );
    if (!high.length) return [];
    return Object.entries(surface.files)
        .filter(
            ([file, f]) =>
                !planned.has(file) &&
                f.classes.length &&
                high.some((a) => covers(a.path, file)),
        )
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, TEAM_FILES_ADDED)
        .flatMap(([filePath, f]) =>
            f.classes.map((vulnerabilityClass) => ({
                filePath,
                vulnerabilityClass,
            })),
        );
}
export function withTeamPriority(
    units: ScanUnit[],
    areas: ThreatArea[],
): ScanUnit[] {
    const marked = areas.filter((a) => teamWeight(a.team) > 0);
    if (!marked.length) return units;
    const weightOf = (file: string) =>
        Math.max(
            0,
            ...marked
                .filter((a) => covers(a.path, file))
                .map((a) => teamWeight(a.team)),
        );
    return units
        .map((u, i) => ({ u, i, w: weightOf(u.file) }))
        .sort((a, b) => b.u.priority + b.w - (a.u.priority + a.w) || a.i - b.i)
        .map(({ u, w }) => (w ? { ...u, priority: u.priority + w } : u));
}
