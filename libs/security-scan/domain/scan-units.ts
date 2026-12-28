import { createHash } from 'crypto';

import type {
    SurfaceHit,
    SurfaceMap,
    VulnClass,
} from './surface/surface.types';
import type { ScanUnit } from './security-scan.types';
import { plannedClasses, VULN_CLASSES } from './scan-prompts';
import type { AreaLead } from './investigation';
import { isDeepScanDeniedPath } from './data-manifest';
import { admitFindingPath } from './finding-path';

import { EXTENSION_LANGUAGE, isSkippedPath } from './surface/collect-surface';

export function languageOf(file: string): string {
    const base = file.split('/').pop() ?? '';
    const ext =
        base === 'Rakefile'
            ? 'rake'
            : (base.split('.').pop()?.toLowerCase() ?? '');
    return EXTENSION_LANGUAGE[ext] ?? 'unknown';
}

export function unitId(file: string): string {
    return createHash('sha1').update(file).digest('hex').slice(0, 16);
}

export interface MapCandidate {
    file: string;
    entryPoints: number;
    authChecks: number;
    sinks: number;
    classes: VulnClass[];
    /**
     * The classes are every class because the pattern scan saw nothing in
     * the file to pick them by: a default, not evidence the planner must keep.
     */
    unknownClasses?: boolean;
    sample: string[];
    score: number;
}

/**
 * Tooling the deployed app never runs, ranked after production code: in
 * production the pattern scan put dev scripts and mocks first (many entry
 * points, no auth check), and a $50 scan spent most of its plan on
 * `scripts/*.sh` and `src/mocks/*`. Narrower than the verifier's
 * `isToolingPath` on purpose: a `tools/`, `dev/`, `ci/` or `examples/`
 * segment inside the app is often a route or an agent tool
 * (`app/api/tools/[id]/route.ts`, `libs/mcp-server/tools/…`), so those
 * count only at the repository root.
 */
const NON_PRODUCTION_ANYWHERE =
    /(?:^|\/)(?:mocks?|__mocks__|e2e|evals?|benchmarks?|\.claude|\.storybook|\.github|\.circleci|\.gitlab)\//i;
const NON_PRODUCTION_AT_ROOT =
    /^(?:scripts?|tools?|dev|devtools|ci|examples?|samples?|docs?)\//i;

export function isNonProductionPath(file: string): boolean {
    const p = file
        .replace(/\\/g, '/')
        .replace(/\/{2,}/g, '/')
        .replace(/^(?:\.\/)+|^\//, '');
    return (
        NON_PRODUCTION_ANYWHERE.test(p) ||
        NON_PRODUCTION_AT_ROOT.test(p) ||
        /\.sh$/i.test(p)
    );
}

/**
 * The lenses a file gets when the pattern scan saw no class in it. The AI
 * lens is not one of them: it runs only where the patterns saw a model or
 * MCP call, or where the planner asks for it. Nor is rule abuse, which only
 * the planner asks for: few files hold such a rule.
 */
const UNMAPPED_LENSES = plannedClasses().filter((c) => c !== 'llm');

/** Below every production candidate, whatever its pattern hits. */
const NON_PRODUCTION_PENALTY = 200;

/** A planner priority on tooling: after every production area. */
const NON_PRODUCTION_MAX_PRIORITY = 5;

/**
 * Files worth auditing, most promising first: a file where outside input
 * enters AND a dangerous operation sits scores highest; a sink alone next;
 * an entry point alone (a candidate for a missing authorization check) last.
 */
export function rankCandidates(
    surface: SurfaceMap,
    /** The plan's own limit; no default cut, so no file falls out unseen. */
    limit = Number.POSITIVE_INFINITY,
    sourceFiles: string[] = [],
): MapCandidate[] {
    const sourceSet = new Set(sourceFiles);
    const hitsByFile = new Map<string, SurfaceHit[]>();
    for (const hit of surface.hits) {
        const list = hitsByFile.get(hit.file) ?? [];
        list.push(hit);
        hitsByFile.set(hit.file, list);
    }

    const candidates = Object.entries(surface.files).map(([file, f]) => {
        const classes = new Set<VulnClass>(f.classes);
        // Where outside input enters, a missing check (authz), input reaching
        // a sink the pattern scan did not know (injection) and an unsafe
        // web setting (misconfiguration) are the likeliest bugs, whatever
        // sinks the patterns saw.
        if (f.entryPoints > 0) {
            classes.add('authz');
            classes.add('injection');
            // A route served to a browser is where CSRF and cookie flags live.
            classes.add('misconfiguration');
            // Work an outside caller can make the server do without bound.
            classes.add('resource_exhaustion');
        }
        // A model or MCP call is where the AI lens starts, not a dangerous
        // operation: it does not lift a route file above the others.
        const dangerous =
            f.sinks -
            (hitsByFile.get(file) ?? []).filter(
                (h) => h.role === 'sink' && h.vulnClass === 'llm',
            ).length;
        const score =
            (f.entryPoints > 0 && dangerous > 0 ? 50 : 0) +
            Math.min(f.sinks, 10) * 4 +
            Math.min(f.entryPoints, 10) * 2 -
            (f.authChecks > 0 && f.sinks === 0 ? 5 : 0) -
            (isNonProductionPath(file) ? NON_PRODUCTION_PENALTY : 0);
        const sample = (hitsByFile.get(file) ?? [])
            .filter((h) => h.role !== 'auth_check')
            .slice(0, 3)
            .map(
                (h) =>
                    `${h.line}: [${h.role}${h.vulnClass ? `/${h.vulnClass}` : ''}] ${h.text.trim().slice(0, 100)}`,
            );
        return {
            file,
            entryPoints: f.entryPoints,
            authChecks: f.authChecks,
            sinks: f.sinks,
            classes: classes.size
                ? VULN_CLASSES.filter((c) => classes.has(c))
                : sourceSet.has(file)
                  ? [...UNMAPPED_LENSES]
                  : [],
            ...(!classes.size && sourceSet.has(file)
                ? { unknownClasses: true }
                : {}),
            sample,
            score,
        };
    });

    const mapped = new Set(candidates.map((c) => c.file));
    for (const file of sourceFiles) {
        if (mapped.has(file) || isSkippedPath(file)) continue;
        candidates.push({
            file,
            entryPoints: 0,
            authChecks: 0,
            sinks: 0,
            classes: [...UNMAPPED_LENSES],
            unknownClasses: true,
            sample: [],
            score:
                -10 - (isNonProductionPath(file) ? NON_PRODUCTION_PENALTY : 0),
        });
    }
    return candidates
        .filter((c) => c.classes.length > 0)
        .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
        .slice(0, limit);
}

/** The plan without the model: one unit per candidate, in rank order. */
export function heuristicUnits(
    candidates: MapCandidate[],
    maxUnits: number,
): ScanUnit[] {
    return candidates.slice(0, maxUnits).map((c, i) => ({
        id: unitId(c.file),
        file: c.file,
        relatedFiles: [],
        language: languageOf(c.file),
        classes: c.classes,
        priority: Math.max(0, 100 - i),
        reasons: [
            `pattern scan: ${c.entryPoints} entry point(s), ${c.sinks} dangerous operation(s), ${c.authChecks} auth check(s)`,
        ],
    }));
}

export interface MapPlanUnit {
    file: string;
    relatedFiles?: string[];
    classes?: string[];
    priority?: number;
    reason?: string;
}

/**
 * The model's plan, held to the repository: paths that are not in it are
 * dropped (a model can invent one), classes are limited to the five, and the
 * heuristic's own candidates fill whatever room the plan left.
 */
export function mergeMapPlan(params: {
    plan: MapPlanUnit[];
    candidates: MapCandidate[];
    existingFiles: Set<string>;
    maxUnits: number;
    /** Whether the planner was offered the rule-abuse class. */
    ruleAbuse?: boolean;
}): ScanUnit[] {
    const offered: string[] = plannedClasses(params.ruleAbuse);
    const units: ScanUnit[] = [];
    const seen = new Set<string>();
    const candidateByFile = new Map(params.candidates.map((c) => [c.file, c]));

    const normalize = (p: string) => p.trim().replace(/^\.?\//, '');

    // Production entries first, so a planner that lists tooling first cannot
    // fill the limit with it and leave production files out.
    const plan = [
        ...params.plan.filter((i) => !isNonProductionPath(i.file.trim())),
        ...params.plan.filter((i) => isNonProductionPath(i.file.trim())),
    ];
    for (const item of plan) {
        const file = normalize(item.file);
        if (
            !file ||
            isSkippedPath(file) ||
            seen.has(file) ||
            !params.existingFiles.has(file)
        ) {
            continue;
        }
        // The model adds classes; it never drops what the pattern scan saw.
        // On a file the pattern scan saw nothing in, the planner's classes
        // are the only reading there is: every class there ran seven lenses
        // on a models file or a settings module. VULN_CLASSES keeps the order.
        const candidate = candidateByFile.get(file);
        const planned = (item.classes ?? []).filter((c) => offered.includes(c));
        const wanted = new Set<string>([
            ...planned,
            ...(candidate?.unknownClasses && planned.length
                ? []
                : (candidate?.classes ?? [])),
        ]);
        const finalClasses = VULN_CLASSES.filter((c) => wanted.has(c));
        if (!finalClasses.length) {
            continue;
        }
        seen.add(file);
        units.push({
            id: unitId(file),
            file,
            relatedFiles: (item.relatedFiles ?? [])
                .map(normalize)
                .filter((f) => f !== file && params.existingFiles.has(f))
                .slice(0, 5),
            language: languageOf(file),
            classes: finalClasses,
            priority: isNonProductionPath(file)
                ? Math.min(
                      clampPriority(item.priority),
                      NON_PRODUCTION_MAX_PRIORITY,
                  )
                : clampPriority(item.priority),
            reasons: [
                ...(candidateByFile.has(file)
                    ? []
                    : ['added by the planner: the pattern scan missed it']),
                ...(item.reason ? [item.reason] : []),
            ],
        });
        if (units.length >= params.maxUnits) {
            break;
        }
    }

    units.sort(
        (a, b) => b.priority - a.priority || a.file.localeCompare(b.file),
    );
    // The heuristic fills the room the plan left, after it and in its own
    // risk order: units run in this order, and sorting these in would tie
    // them all at one priority and run them by file name.
    for (const unit of heuristicUnits(
        params.candidates.filter((c) => !seen.has(c.file)),
        params.maxUnits - units.length,
    )) {
        units.push({
            ...unit,
            priority: Math.min(
                unit.priority,
                isNonProductionPath(unit.file)
                    ? NON_PRODUCTION_MAX_PRIORITY
                    : 10,
            ),
        });
    }
    // Units run in this order: tooling goes after every production area,
    // the planner's and the heuristic's alike.
    return [
        ...units.filter((u) => !isNonProductionPath(u.file)),
        ...units.filter((u) => isNonProductionPath(u.file)),
    ];
}

function clampPriority(value: number | undefined): number {
    return Math.max(0, Math.min(100, Math.round(value ?? 50)));
}

/**
 * The plan with every open finding's file read again for its class: a fix
 * that removed the dangerous operation leaves the pattern scan nothing to
 * draw it back, and a file no lens reads for a class never resolves that
 * class's findings. A file no longer in the repository is left out (the
 * scan resolves its findings as gone). Added after the plan, so they never
 * push a new candidate out of it.
 *
 * `finished`: units of a carried-on plan already done. They stay done, and
 * the classes they lack go to a unit of their own, so only those run.
 */
export function withRevisits(
    units: ScanUnit[],
    revisit: Array<{ filePath: string; vulnerabilityClass: string }>,
    existingFiles: ReadonlySet<string>,
    finished: ReadonlySet<string> = new Set(),
): ScanUnit[] {
    const wanted = new Map<string, Set<string>>();
    for (const { filePath, vulnerabilityClass } of revisit) {
        const file = filePath.trim().replace(/^\.?\//, '');
        if (!existingFiles.has(file)) continue;
        wanted.set(
            file,
            (wanted.get(file) ?? new Set()).add(vulnerabilityClass),
        );
    }
    const lacking = (have: ReadonlySet<string>, want: Set<string>) =>
        VULN_CLASSES.filter((c) => want.has(c) && !have.has(c));
    // Every class each file's units read, finished or not.
    const coveredByFile = new Map<string, Set<string>>();
    for (const unit of units) {
        const covered = coveredByFile.get(unit.file) ?? new Set<string>();
        unit.classes.forEach((c) => covered.add(c));
        coveredByFile.set(unit.file, covered);
    }
    const merged: ScanUnit[] = [];
    for (const unit of units) {
        const want = wanted.get(unit.file);
        // Missing from every unit of the file, not just this one: a class
        // another unit reads is not read twice.
        const missing = want
            ? lacking(coveredByFile.get(unit.file) ?? new Set(), want)
            : [];
        if (!missing.length || finished.has(unit.id)) {
            merged.push(unit);
            continue;
        }
        // An unfinished unit takes the classes it lacks: they run with it.
        wanted.delete(unit.file);
        const all = new Set<string>([...unit.classes, ...missing]);
        merged.push({
            ...unit,
            classes: VULN_CLASSES.filter((c) => all.has(c)),
        });
    }
    const ids = new Set(merged.map((u) => u.id));
    for (const [file, want] of wanted) {
        const covered = coveredByFile.get(file);
        const classes = lacking(covered ?? new Set(), want);
        if (!classes.length) continue;
        // Named by its classes: a plan carried on twice can already hold an
        // earlier revisit of the file, for other classes.
        const id = covered
            ? unitId(`${file}#revisit:${classes.join(',')}`)
            : unitId(file);
        if (ids.has(id)) continue;
        ids.add(id);
        merged.push({
            id,
            file,
            relatedFiles: [],
            language: languageOf(file),
            classes,
            priority: 0,
            reasons: [
                'an open finding is here: read again to see if it was fixed',
            ],
        });
    }
    return merged;
}

/** The first reason of an area a lead opened: how one is told from a planned one. */
export const LEAD_REASON =
    'an investigator of another area saw something here and did not follow it:';
export const isLeadUnit = (unit: ScanUnit) => unit.reasons[0] === LEAD_REASON;

/** At most one area in ten of the plan, and never more than this. */
const MAX_LEAD_UNITS = 5;

/**
 * The areas an investigator's leads open: one class of one file each, when
 * the file is one a scan may read, the class is one it plans for, and no
 * area reads that class there already. The cap counts what the plan holds,
 * so a scan carried on does not start it again, and an area a lead opened
 * opens no other: a scan follows a trail one step and always ends.
 */
export function leadUnits(params: {
    units: readonly ScanUnit[];
    from: ScanUnit;
    leads: readonly AreaLead[];
    files: ReadonlySet<string>;
    /** Per file, the classes an earlier scan's conclusion still covers. */
    held?: ReadonlyMap<string, ReadonlySet<VulnClass>>;
    ruleAbuse?: boolean;
}): ScanUnit[] {
    const { units, from } = params;
    if (isLeadUnit(from)) return [];
    const allowed = plannedClasses(params.ruleAbuse);
    const opened = units.filter(isLeadUnit).length;
    const cap = Math.min(
        MAX_LEAD_UNITS,
        Math.ceil((units.length - opened) / 10),
    );
    const added: ScanUnit[] = [];
    for (const { file: spelled, vulnClass, why } of params.leads) {
        if (opened + added.length >= cap) break;
        const path = admitFindingPath(spelled, params.files);
        if ('rejected' in path) continue;
        const { file } = path;
        if (
            !allowed.includes(vulnClass) ||
            isDeepScanDeniedPath(file) ||
            isNonProductionPath(file) ||
            params.held?.get(file)?.has(vulnClass) ||
            [...units, ...added].some(
                (u) => u.file === file && u.classes.includes(vulnClass),
            )
        )
            continue;
        added.push({
            id: unitId(`${file}#lead:${vulnClass}`),
            file,
            relatedFiles: from.file === file ? [] : [from.file],
            language: languageOf(file),
            classes: [vulnClass],
            priority: from.priority,
            reasons: [LEAD_REASON, why],
        });
    }
    return added;
}

/** Source without a framework hit still belongs at the tail of the plan. */
export function isSourceFile(file: string): boolean {
    return (
        !isSkippedPath(file) &&
        (languageOf(file) !== 'unknown' ||
            /\.(?:vue|svelte|astro|html?|ejs|pug|hbs|erb|jsp|xml|sql|lua|clj[sc]?|erl|hs|m|mm|pl|pm|r)$/i.test(
                file,
            ))
    );
}
