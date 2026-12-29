// The PR selection a recipe declares (`suite.pr_selection`, docs/runtime/e2e-suites.md section 6.3): a pull request runs the specs
// whose header says they always run, plus the specs of the areas its changed files touch. The tags are comment lines in the first
// lines of each spec file; the areas are a JSON map of area to globs at the PR head. Pure: the product reads the files and passes
// their text. Any input it cannot trust gives an error, never a shorter list: the caller then runs what it runs without it.

import { parsedJson } from '@libs/runtime/contracts/json-text';

/** `suite.pr_selection` resolved (the recipe's snake_case keys in camelCase, defaults filled). */
export interface PrSelectionRule {
    /** How many lines of a spec file the tags are read from. */
    headerLines: number;
    /** A spec whose first value of `tag` is `value` always runs. */
    always?: { tag: string; value: string };
    /**
     * A spec runs when one of its `tag` values names an area the change touches (and, with `when`, its first `when.tag` value is
     * `when.value`). `root`: the directory the map's globs are relative to, from the repository root; absent is the root.
     */
    areas?: { file: string; tag: string; when?: { tag: string; value: string }; root?: string };
}

export const PR_SELECTION_LIMITS = {
    /** The most spec files whose headers are read; a suite past it runs without PR selection. */
    specs: 2_000,
    /** The largest spec file read; a larger one is not read, so the suite runs without PR selection. */
    specBytes: 512 * 1024,
    /** The largest area map. */
    mapBytes: 256 * 1024,
    areas: 500,
    globs: 5_000,
    globChars: 512,
    /** `**` segments in one glob: each is a `.+`, and more of them backtrack too long on a deep path. */
    globStars: 4,
} as const;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The first value of each single-valued tag, and every value of the multi-valued one, in the first `headerLines` lines. */
export function specTagsOf(source: string, rule: PrSelectionRule): { first: Record<string, string | undefined>; areas: string[] } {
    const header = source.split('\n').slice(0, rule.headerLines);
    const singles = [...new Set([rule.always?.tag, rule.areas?.when?.tag].filter((t): t is string => !!t))];
    const first: Record<string, string | undefined> = {};
    const areas: string[] = [];
    const single = new Map(singles.map((t) => [t, new RegExp(`^//\\s*@${escape(t)}\\s+(\\S+)\\s*$`)]));
    const multi = rule.areas ? new RegExp(`^//\\s*@${escape(rule.areas.tag)}\\s+(.+?)\\s*$`) : undefined;
    for (const line of header) {
        for (const [tag, re] of single) {
            const m = line.match(re);
            if (m && first[tag] === undefined) first[tag] = m[1];
        }
        const d = multi ? line.match(multi) : null;
        if (d) areas.push(...d[1].split(/\s+/));
    }
    return { first, areas };
}

/**
 * An area glob as a pattern: `**` as a whole segment is one or more characters (across `/`), `*` is any run without `/`, every
 * other regex character is literal except `?`, which stays a regex `?` (the glob dialect the selection reproduces). Throws on a
 * glob that is not a valid pattern.
 */
export function areaGlobPattern(glob: string): RegExp {
    return new RegExp(
        '^' +
            glob
                .split('/')
                .map((seg) => (seg === '**' ? '(?:.+)' : seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')))
                .join('/') +
            '$',
    );
}

/** `{ "<area>": ["<glob>", ...] }` with its globs compiled, or why it cannot be used. */
export function parseAreaMap(text: string): { ok: true; areas: Map<string, RegExp[]> } | { ok: false; error: string } {
    if (new TextEncoder().encode(text).length > PR_SELECTION_LIMITS.mapBytes) return { ok: false, error: 'map_too_large' };
    const parsed = parsedJson(text);
    if (!parsed.ok) return { ok: false, error: 'map_not_json' };
    const raw = parsed.value;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'map_not_object' };
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length > PR_SELECTION_LIMITS.areas) return { ok: false, error: 'map_too_many_areas' };
    const areas = new Map<string, RegExp[]>();
    let globs = 0;
    for (const [area, list] of entries) {
        if (!Array.isArray(list) || !list.every((g): g is string => typeof g === 'string' && g.length > 0 && g.length <= PR_SELECTION_LIMITS.globChars)) return { ok: false, error: 'map_bad_globs' };
        globs += list.length;
        if (globs > PR_SELECTION_LIMITS.globs) return { ok: false, error: 'map_too_many_globs' };
        const compiled: RegExp[] = [];
        for (const g of list) {
            if (g.split('/').filter((s) => s === '**').length > PR_SELECTION_LIMITS.globStars) return { ok: false, error: 'map_bad_globs' };
            // `?` is the one character areaGlobPattern leaves unescaped and the map does not support: refused here, so compiling cannot throw.
            if (g.includes('?')) return { ok: false, error: 'map_bad_globs' };
            compiled.push(areaGlobPattern(g));
        }
        areas.set(area, compiled);
    }
    return { ok: true, areas };
}

/**
 * The changed files as the map's globs see them: with a `root`, only the files inside it, with its prefix taken off; without one
 * (or `.`), every file as is. A file outside the root never touches an area.
 */
export function changedUnderRoot(changed: readonly string[], root: string | undefined): string[] {
    const dir = (root ?? '').replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (dir === '' || dir === '.') return [...changed];
    const prefix = `${dir}/`;
    return changed.filter((f) => f.startsWith(prefix) && f.length > prefix.length).map((f) => f.slice(prefix.length));
}

/** The areas whose globs match one of the changed files, in the map's order. */
export function touchedAreasOf(areas: ReadonlyMap<string, readonly RegExp[]>, changed: readonly string[]): string[] {
    return [...areas].filter(([, globs]) => changed.some((f) => globs.some((g) => g.test(f)))).map(([area]) => area);
}

export interface PrSelectionInput {
    rule: PrSelectionRule;
    /** Every spec of the suite at the PR head with its file's text, in the suite's order. */
    specs: ReadonlyArray<{ path: string; source: string }>;
    /** The PR's changed files, relative to the repository root (`rule.areas.root` decides which of them the map sees). */
    changed: readonly string[];
    /** The area map's text at the PR head; needed when the rule has `areas`. */
    areaMap?: string;
}

/**
 * Why no area was touched, when the rule has areas and none was: every changed file is outside `areas.root`, or none matched a
 * glob of the map.
 */
export type NoAreaReason = 'no_changed_file_under_root' | 'no_glob_matched';

export type PrSelectionResult =
    | { ok: true; specs: string[]; total: number; always?: string; areas: string[]; noArea?: { reason: NoAreaReason; changed: number; underRoot: number } }
    | { ok: false; error: string; noArea?: { reason: NoAreaReason; changed: number; underRoot: number } };

/**
 * The specs a pull request runs under its recipe's PR selection: a spec whose first `always.tag` is `always.value`, or (when its
 * first `areas.when.tag` is `areas.when.value`, if `when` is set) one of whose `areas.tag` values is a touched area. An error when
 * the map is missing or invalid, or when nothing is selected (a list nobody can explain is never trusted to be empty).
 */
export function selectPrSpecs(i: PrSelectionInput): PrSelectionResult {
    const { rule } = i;
    if (!rule.always && !rule.areas) return { ok: false, error: 'no_rule' };
    let touched: string[] = [];
    let noArea: { reason: NoAreaReason; changed: number; underRoot: number } | undefined;
    if (rule.areas) {
        if (i.areaMap === undefined) return { ok: false, error: 'map_missing' };
        const map = parseAreaMap(i.areaMap);
        if ('error' in map) return { ok: false, error: map.error };
        const under = changedUnderRoot(i.changed, rule.areas.root);
        touched = touchedAreasOf(map.areas, under);
        if (touched.length === 0) noArea = { reason: under.length === 0 ? 'no_changed_file_under_root' : 'no_glob_matched', changed: i.changed.length, underRoot: under.length };
    }
    // Shared entry points affect every tagged area, even one not yet in the path map.
    // Keep the tier filter below so a shared change cannot opt a quarantined spec back in.
    const reached = new Set(touched);
    const allAreas = reached.has('*');
    const specs = i.specs
        .filter(({ source }) => {
            const tags = specTagsOf(source, rule);
            if (rule.always && tags.first[rule.always.tag] === rule.always.value) return true;
            if (!rule.areas) return false;
            const when = rule.areas.when;
            if (when && tags.first[when.tag] !== when.value) return false;
            return tags.areas.some((a) => allAreas || reached.has(a));
        })
        .map((s) => s.path);
    if (specs.length === 0) return { ok: false, error: 'none_selected', ...(noArea ? { noArea } : {}) };
    return { ok: true, specs, total: i.specs.length, ...(rule.always ? { always: `@${rule.always.tag} ${rule.always.value}` } : {}), areas: touched, ...(noArea ? { noArea } : {}) };
}
