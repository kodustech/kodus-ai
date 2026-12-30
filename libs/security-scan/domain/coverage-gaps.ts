import type { VulnClass } from './surface/surface.types';
import type { ScanUnit, ScanUnitProgress } from './security-scan.types';

/** The most areas a scan lists by name; the rest is a count. */
export const MAX_NOT_EXAMINED = 25;

/** An area of the plan the scan did not read to the end, and which checks. */
export interface ScanNotExamined {
    file: string;
    classes: VulnClass[];
    /** failed: a check ran and did not finish; not_reached: the limit came first. */
    state: 'failed' | 'not_reached';
    /** Findings a unit stopped at the limit kept; omitted when none. */
    findings?: number;
}

/**
 * The areas a finished scan leaves unread, so a clean result is not taken
 * for full coverage: per failed or unreached unit, the classes no lens read
 * to the end (read by this scan, an earlier slice or inherited from the
 * scan of the same commit it carries on). Units not reached are listed after
 * failed ones, both in plan priority.
 */
export function notExaminedAreas(
    units: readonly ScanUnit[],
    progress: readonly ScanUnitProgress[],
): { areas: ScanNotExamined[]; total: number } {
    const byId = new Map(progress.map((p) => [p.unitId, p]));
    const all: ScanNotExamined[] = [];
    for (const unit of [...units].sort((a, b) => b.priority - a.priority)) {
        const p = byId.get(unit.id);
        if (!p || (p.state !== 'failed' && p.state !== 'skipped_budget')) {
            continue;
        }
        const read = new Set<VulnClass>([
            ...(p.examinedByClass ?? []).map((e) => e.vulnerabilityClass),
            ...(p.lensesExamined ?? []),
            ...(p.lensesInherited ?? []),
        ]);
        const classes = (unit.classes ?? []).filter((c) => !read.has(c));
        if (!classes.length) continue;
        all.push({
            file: unit.file,
            classes,
            state: p.state === 'failed' ? 'failed' : 'not_reached',
            ...(p.state === 'skipped_budget' && p.findings > 0
                ? { findings: p.findings }
                : {}),
        });
    }
    const failedFirst = [
        ...all.filter((a) => a.state === 'failed'),
        ...all.filter((a) => a.state === 'not_reached'),
    ];
    return {
        areas: failedFirst.slice(0, MAX_NOT_EXAMINED),
        total: failedFirst.length,
    };
}

/**
 * How far this scan read each class of vulnerability across its plan:
 * read (every area that called for it was read to the end), partly (some
 * were), not_read (none were). Classes no area called for are left out:
 * the plan never asked for them, which says nothing about the code.
 */
export interface ClassCoverage {
    vulnerabilityClass: VulnClass;
    state: 'read' | 'partly' | 'not_read';
    read: number;
    total: number;
}

export function classCoverage(
    units: readonly ScanUnit[],
    progress: readonly ScanUnitProgress[],
): ClassCoverage[] {
    const byId = new Map(progress.map((p) => [p.unitId, p]));
    const tally = new Map<VulnClass, { read: number; total: number }>();
    for (const unit of units) {
        const p = byId.get(unit.id);
        const read = new Set<VulnClass>(
            p?.state === 'done'
                ? unit.classes
                : [
                      ...(p?.examinedByClass ?? []).map(
                          (e) => e.vulnerabilityClass,
                      ),
                      ...(p?.lensesExamined ?? []),
                      ...(p?.lensesInherited ?? []),
                  ],
        );
        for (const c of unit.classes ?? []) {
            const t = tally.get(c) ?? { read: 0, total: 0 };
            t.total++;
            if (read.has(c)) t.read++;
            tally.set(c, t);
        }
    }
    return [...tally]
        .map(([vulnerabilityClass, { read, total }]) => ({
            vulnerabilityClass,
            state:
                read === total
                    ? ('read' as const)
                    : read
                      ? ('partly' as const)
                      : ('not_read' as const),
            read,
            total,
        }))
        .sort(
            (a, b) =>
                ['not_read', 'partly', 'read'].indexOf(a.state) -
                    ['not_read', 'partly', 'read'].indexOf(b.state) ||
                b.total - a.total,
        );
}

/**
 * Files stopped halfway: not done, with at least one check that finished
 * (read by this scan, an earlier slice or inherited). Files read in full
 * are `unitsDone`; these are the other files the per-type table counts.
 */
export function unitsPartlyRead(
    units: readonly ScanUnit[],
    progress: readonly ScanUnitProgress[],
): number {
    const byId = new Map(progress.map((p) => [p.unitId, p]));
    let partly = 0;
    for (const unit of units) {
        const p = byId.get(unit.id);
        if (!p || p.state === 'done') continue;
        const read = new Set<VulnClass>([
            ...(p.examinedByClass ?? []).map((e) => e.vulnerabilityClass),
            ...(p.lensesExamined ?? []),
            ...(p.lensesInherited ?? []),
        ]);
        if ((unit.classes ?? []).some((c) => read.has(c))) partly++;
    }
    return partly;
}

/**
 * Checks done and planned: one check is one file for one type of
 * vulnerability, the unit the per-type table counts. The sum of the table's
 * reads is the checks done.
 */
export function checksOf(byClass: readonly ClassCoverage[]): {
    checksDone: number;
    checksPlanned: number;
} {
    return {
        checksDone: byClass.reduce((sum, c) => sum + c.read, 0),
        checksPlanned: byClass.reduce((sum, c) => sum + c.total, 0),
    };
}
