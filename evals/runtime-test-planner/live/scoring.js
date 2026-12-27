// What one planner run on a case scores, and the summary over runs.
//
// A bug case is caught only by a finding on the changed route with the
// difference the bug makes (the status pair, or the response field). Any
// other finding is not the bug. A clean case is "tested and clean" only when
// at least one probe on a changed route was compared and found no difference,
// and no probe made a finding; with no such probe it is "nothing tested",
// never a pass. A planner that failed (no plan, an error, the deadline)
// counts as a miss on a bug case and as nothing tested on a clean one; only a
// side that did not boot is left out of the denominator.

/** 'METHOD /path' of a played probe, without the query. */
function routeOf(p) {
    return `${String(p.method ?? '').toUpperCase()} ${String(p.path ?? '').split('?')[0]}`;
}

function onRoute(p, routes) {
    return routes.includes(routeOf(p));
}

/** A field path of the response diff names `field` (json.data.members[0].email names email). */
function namesField(fieldPath, field) {
    return new RegExp(`(^|[.\\]])${field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[.[])`).test(fieldPath);
}

/** Does this finding show the bug the case expects? */
function showsBug(p, expect) {
    if (p.verdict !== 'finding' || !onRoute(p, [expect.route])) return false;
    if (expect.status) {
        if (!p.statusChange || p.statusChange.base !== expect.status.base || p.statusChange.pr !== expect.status.pr) return false;
    }
    if (expect.field) {
        if (!(p.fields ?? []).some((f) => namesField(f, expect.field))) return false;
    }
    return true;
}

/**
 * One run's outcome.
 * @param c        the case: { acts, expect: { route, status?, field? } } or { acts: false, routes: [...] }
 * @param run      { failed?: string, played: Array<{ method, path, verdict, statusChange?, fields? }> }
 */
function outcome(c, run) {
    const played = run.played ?? [];
    const findings = played.filter((p) => p.verdict === 'finding');
    const changed = c.acts ? [c.expect.route] : c.routes;
    const coverage = { changed: changed.length, compared: changed.filter((r) => played.some((p) => routeOf(p) === r && ['finding', 'not_reproduced'].includes(p.verdict))).length };
    if (c.acts) {
        if (run.failed) return { result: 'missed', why: `planner: ${run.failed}`, coverage, otherFindings: 0 };
        const caught = findings.filter((p) => showsBug(p, c.expect));
        return {
            result: caught.length ? 'caught' : 'missed',
            why: caught.length ? undefined : findings.length ? 'findings, none with the expected difference on the route' : 'no finding',
            coverage,
            otherFindings: findings.length - caught.length,
        };
    }
    if (findings.length) return { result: 'false_finding', coverage, findings: findings.map(routeOf) };
    if (run.failed) return { result: 'nothing_tested', why: `planner: ${run.failed}`, coverage };
    const clean = played.some((p) => p.verdict === 'not_reproduced' && onRoute(p, changed));
    return { result: clean ? 'tested_clean' : 'nothing_tested', why: clean ? undefined : 'no probe on a changed route was compared', coverage };
}

/** Median of numbers; undefined for none. */
function median(xs) {
    if (!xs.length) return undefined;
    const v = [...xs].sort((x, y) => x - y);
    const mid = Math.floor(v.length / 2);
    return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/**
 * Counts per planner and case, in runs: a comparison is one case between two
 * planners, so nothing here adds up across cases. Boot failures are outside
 * every denominator; planner failures are in it.
 */
function summarize(runs) {
    const by = {};
    for (const r of runs) {
        const s = ((by[r.planner] ??= {})[r.case] ??= { acts: r.acts, runs: 0, caught: 0, missed: 0, tested_clean: 0, false_finding: 0, nothing_tested: 0, bootFailures: 0, plannerFailures: 0, compared: [] });
        if (r.bootFailure) {
            s.bootFailures++;
            continue;
        }
        s.runs++;
        if (r.failed) s.plannerFailures++;
        s[r.outcome.result]++;
        s.compared.push(r.outcome.coverage?.compared ?? 0);
    }
    for (const cases of Object.values(by)) {
        for (const s of Object.values(cases)) {
            s.medianCompared = median(s.compared);
            s.line = s.acts
                ? `caught ${s.caught}/${s.runs}`
                : `tested clean ${s.tested_clean}/${s.runs} · false findings ${s.false_finding}/${s.runs} · nothing tested ${s.nothing_tested}/${s.runs}`;
            s.line += ` · median routes compared ${s.medianCompared ?? '-'} · planner failures ${s.plannerFailures} · boot failures ${s.bootFailures} (excluded)`;
        }
    }
    return by;
}

module.exports = { outcome, summarize, median, routeOf, namesField, showsBug };
