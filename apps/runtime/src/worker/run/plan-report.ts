import { CHANGE_INTENT_MAX } from '@libs/runtime/contracts/run-plan';
import { type PlanReportProbe, REPORT_ALSO_VIA_MAX, type RunPlanReport } from '@libs/runtime/run';

import type { AgentPlan } from '../agent/runtime-agent';
import type { Canary } from '../canary/canary';
import { boundedText } from './run-evidence';

// What the planner planned, as the Run's report keeps it (RuntimeRunProjection.plan, in `report`), so nobody digs logs
// for it: the accepted probes by method and path (never a header or a body), what it could not prove, what the checks
// refused, and each exploration command with its exit and the step whose evidence holds its output (never the output itself). Every text from the machine or the
// model goes through the redaction the output evidence has (token patterns, then the Run's canaries) before it is cut.
// The block stays under PLAN_REPORT_MAX_BYTES: the report is jsonb.

export const PLAN_REPORT_MAX_BYTES = 8_000;
const LINES_MAX = 10;
const LINE_CHARS = 500;
const ID_CHARS = 128;
const ROUTE_CHARS = 200;
const CANDIDATES_PER_FILE = 8;
const CANDIDATE_FILES_MAX = 10;

const bytes = (r: RunPlanReport) => Buffer.byteLength(JSON.stringify(r), 'utf8');

export function planReportOf(plan: AgentPlan, canaries: Canary[] = []): RunPlanReport {
    const clean = (text: string, max: number) => boundedText(text, max, canaries).text.replace(/[\r\n]+/g, ' ');
    const probes: PlanReportProbe[] = plan.probes.map((p) => {
        const spec = p.probe.spec;
        const given = (p.given ?? []).map((g) => clean(`${g.method} ${g.path}`, ROUTE_CHARS));
        return {
            id: clean(p.probe.id, ID_CHARS),
            entryPoint: clean(p.entryPoint, ROUTE_CHARS),
            ...(p.via ? { via: clean(p.via, ROUTE_CHARS) } : {}),
            ...(p.alsoVia?.length ? { alsoVia: p.alsoVia.slice(0, REPORT_ALSO_VIA_MAX).map((f) => clean(f, ROUTE_CHARS)) } : {}),
            kind: spec.kind,
            ...(spec.kind === 'http' ? { request: clean(`${spec.method} ${spec.path}`, ROUTE_CHARS) } : {}),
            givenCount: given.length,
            ...(given.length ? { given } : {}),
            ...(p.assertions ? { assertionStatus: p.assertions.status } : {}),
        };
    });
    const lines = (list: string[]) => [...new Set(list.map((l) => clean(l, LINE_CHARS)).filter(Boolean))].slice(0, LINES_MAX);
    const report: RunPlanReport = {
        ...(plan.plannerVersion ? { plannerVersion: clean(plan.plannerVersion, 64) } : {}),
        ...(plan.reusedFrom ? { reusedFrom: clean(plan.reusedFrom, 64) } : {}),
        ...(plan.rounds !== undefined ? { rounds: plan.rounds } : {}),
        ...(plan.changeIntent && clean(plan.changeIntent, CHANGE_INTENT_MAX) ? { changeIntent: clean(plan.changeIntent, CHANGE_INTENT_MAX) } : {}),
        explored: plan.explored,
        probes,
        cannotProve: lines(plan.cannotProve),
        rejected: lines(plan.rejected.map((r) => r.reason)),
        ...(plan.recon ? { recon: { probes: plan.recon.probes, doubts: plan.recon.doubts, revised: plan.recon.revised, ...(plan.recon.unplayed ? { unplayed: plan.recon.unplayed } : {}) } } : {}),
        ...(plan.candidates && Object.keys(plan.candidates).length
            ? {
                  candidates: Object.fromEntries(
                      Object.entries(plan.candidates)
                          .slice(0, CANDIDATE_FILES_MAX)
                          .map(([file, list]) => [clean(file, ROUTE_CHARS), list.slice(0, CANDIDATES_PER_FILE).map((c) => ({ route: clean(c.route, ROUTE_CHARS), calls: c.calls }))]),
                  ),
              }
            : {}),
        exploration: (plan.exploration ?? []).slice(0, 10).map((c) => ({
            index: c.index,
            command: clean(c.command, 120),
            ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
            ...(c.error ? { error: clean(c.error, 64) } : {}),
            // Its output stays in the step's evidence (run-evidence.ts), never in the projection: the step id finds it.
            stepId: c.stepId,
        })),
    };
    return fitBudget(report);
}

/** Shrinks the block until it fits: the cannotProve and rejected lines first (shorter, then fewer), then the candidates, then the given texts and the further files of each probe, then probes last (counted). */
function fitBudget(r: RunPlanReport): RunPlanReport {
    const fits = () => bytes(r) <= PLAN_REPORT_MAX_BYTES;
    if (fits()) return r;
    while (!fits() && (r.cannotProve.length || r.rejected.length)) {
        if (r.cannotProve.length >= r.rejected.length) r.cannotProve = r.cannotProve.slice(0, -1);
        else r.rejected = r.rejected.slice(0, -1);
    }
    if (fits()) return r;
    // The candidates are context, the probes are the plan: they go before probes.
    delete r.candidates;
    if (fits()) return r;
    r.probes = r.probes.map(({ given: _g, ...p }) => p);
    // The longest list of further files loses its last one, until the block fits.
    while (!fits()) {
        const most = Math.max(0, ...r.probes.map((p) => p.alsoVia?.length ?? 0));
        if (!most) break;
        const at = r.probes.findIndex((p) => p.alsoVia?.length === most);
        r.probes = r.probes.map(({ alsoVia, ...p }, i) => {
            const kept = i === at ? alsoVia?.slice(0, -1) : alsoVia;
            return { ...p, ...(kept?.length ? { alsoVia: kept } : {}) };
        });
    }
    let omitted = r.probesOmitted ?? 0;
    while (!fits() && r.probes.length) {
        r.probes = r.probes.slice(0, -1);
        omitted += 1;
        r.probesOmitted = omitted;
    }
    return r;
}
