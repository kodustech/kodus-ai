import { z } from 'zod';
import { promptPath } from './prompt-path';
import type { ScanUnit } from './security-scan.types';
import { maskCredentials } from './credential-shapes';
import type { SurfaceMap, VulnClass } from './surface/surface.types';

/**
 * What Kodus understands about a repository: its sensitive areas, who can
 * reach each one and the data it handles. The scan's planner fills it in
 * (`kodus`); the team corrects it (`team`), and the team's version wins and
 * stays. Both only raise where the scan looks first: neither lowers a
 * severity, drops a finding or hides a file.
 *
 * The team picks from fixed lists, and only Kodus's own sentences built from
 * those picks reach the agents (`teamFacts`). What the planner deduced never
 * reaches them: it is a model's reading of repository text, so it orders the
 * plan and its reason is for people. A team's note is for people too.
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

/** Areas the team may mark on one repository. */
export const MAX_AREAS = 300;
/** Areas one scan may deduce: a list a person reads, not an inventory. */
export const MAX_DEDUCED_AREAS = 10;
/** Files of the team's high areas a plan takes in beyond the planner's pick. */
export const TEAM_FILES_ADDED = 10;

export type TeamMark = {
    exposure?: Exposure;
    assets?: Asset[];
    criticality?: Criticality;
    /** For people: shown on the page, never sent to an agent. */
    note?: string;
    /** The team says this is not an area: hidden, and not deduced again. */
    removed?: true;
};
/** What a scan's planner deduced about an area, from the same fixed lists. */
export type DeducedMark = {
    exposure: Exposure;
    assets: Asset[];
    /** For people, in the model's words: never sent to an agent. */
    reason?: string;
};
export type DeducedArea = DeducedMark & { path: string };
export type ThreatArea = {
    /** A file, or a folder ending in `/`. */
    path: string;
    kodus?: DeducedMark & { at: string };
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
        removed: z.literal(true).optional(),
    })
    .strict();

/** Whether an area covers a file: the file itself, or a folder holding it. */
export const covers = (path: string, file: string) =>
    path.endsWith('/') ? file.startsWith(path) : path === file;

const REASON_CHARS = 140;
const plainReason = (reason: string) => {
    const text = maskCredentials(
        // oxlint-disable-next-line no-control-regex -- strip control characters
        reason.replace(/[\x00-\x1f\x7f]+/g, ' '),
    )
        .replace(/\s+/g, ' ')
        .trim();
    return text.length > REASON_CHARS
        ? text
              .slice(0, REASON_CHARS - 1)
              .replace(/[\uD800-\uDBFF]$/, '')
              .trimEnd() + '…'
        : text;
};

/**
 * The planner's areas, checked in code: a path that holds files of this
 * repository, marks from the lists, and only areas that say something. An
 * area inside one the team removed stays out.
 */
export function deducedAreas(
    answer: Array<{
        path: string;
        exposure: string;
        assets: string[];
        reason: string;
    }>,
    files: Iterable<string>,
    known: ThreatArea[] = [],
): DeducedArea[] {
    const listing = [...files];
    const removed = known.filter((a) => a.team?.removed);
    const out = new Map<string, DeducedArea>();
    for (const area of answer) {
        if (out.size >= MAX_DEDUCED_AREAS) break;
        const given = area.path.trim().replace(/^(\.\/)+/, '');
        const path =
            given.endsWith('/') || listing.includes(given)
                ? given
                : given + '/';
        if (!PATH.test(path) || out.has(path)) continue;
        if (!listing.some((f) => covers(path, f))) continue;
        if (removed.some((r) => covers(r.path, path))) continue;
        const exposure =
            EXPOSURES.find((e) => e === area.exposure) ?? 'unknown';
        const assets = ASSETS.filter((a) => area.assets.includes(a));
        if (exposure === 'unknown' && !assets.length) continue;
        const reason = plainReason(area.reason);
        out.set(path, {
            path,
            exposure,
            assets,
            ...(reason ? { reason } : {}),
        });
    }
    return [...out.values()];
}

/**
 * The areas known before this plan, with what it deduced in their place. A
 * plan that read the whole repository replaces the last deduction; one with
 * nothing to say, or that read only what changed, keeps it.
 */
export function withDeduced(
    areas: ThreatArea[],
    deduced: DeducedArea[],
    whole: boolean,
    at: string,
): ThreatArea[] {
    const byPath = new Map<string, ThreatArea>();
    for (const { kodus, ...area } of areas)
        byPath.set(area.path, {
            ...area,
            ...(kodus && !(whole && deduced.length) ? { kodus } : {}),
        });
    for (const { path, ...kodus } of deduced)
        byPath.set(path, {
            ...byPath.get(path),
            path,
            kodus: { ...kodus, at },
        });
    return [...byPath.values()];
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

/**
 * A folder's name is the repository's text, and this sentence is read as the
 * team's word: a path that could hold a sentence or markup is not repeated.
 */
const areaPath = (path: string) =>
    promptPath(path, 'an area of this repository (its name is left out)');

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
    return `The team marks ${areaPath(area.path)} as ${parts.join('; ')}.`;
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
 * How much an area rises in the plan: the team's version when there is one,
 * else what Kodus deduced, at half the weight, as it is a guess. A guess
 * alone never brings in files the plan left out (`teamRevisits`).
 */
export function areaWeight(area: ThreatArea): number {
    if (area.team) return teamWeight(area.team);
    if (!area.kodus) return 0;
    const { exposure, assets } = area.kodus;
    return teamWeight({ exposure, assets }) / 2;
}

/**
 * Files of an area the team marked high that the plan left out and the map
 * tied to some class: they come in, up to TEAM_FILES_ADDED, as revisits for
 * those classes.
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
/**
 * The plan with the exposed and sensitive areas first: their weight on top
 * of the planner's priority. Nothing leaves the plan.
 */
export function withAreaPriority(
    units: ScanUnit[],
    areas: ThreatArea[],
): ScanUnit[] {
    const marked = areas.filter((a) => areaWeight(a) > 0);
    if (!marked.length) return units;
    const weightOf = (file: string) =>
        Math.max(
            0,
            ...marked
                .filter((a) => covers(a.path, file))
                .map((a) => areaWeight(a)),
        );
    return units
        .map((u, i) => ({ u, i, w: weightOf(u.file) }))
        .sort((a, b) => b.u.priority + b.w - (a.u.priority + a.w) || a.i - b.i)
        .map(({ u, w }) => (w ? { ...u, priority: u.priority + w } : u));
}
