import type { SuiteCiEvent, SuiteCiPolicy } from '@libs/runtime/contracts/suite-ci-events';
import type { ClassifiedTest } from '@libs/runtime/suite';
import type { SuiteTuningHint } from '@libs/runtime/suite/tuning';

import type { RuntimeEnvironmentSuiteView, RuntimeSuiteTuningHintView, RuntimeSuiteFailureGroup, RuntimeSuiteFailureView, RuntimeSuiteHostTimeView, RuntimeSuiteRunView, RuntimeSuiteSpecView, RuntimeSuiteUsage, RuntimeSuiteUsageLine } from '@libs/runtime/contracts/views/suite';

import type { StoredBaselineRequest, StoredBaselineSummary, StoredSelectionMiss, StoredSelectionState, StoredSuiteResultRecord, StoredSuiteRun, StoredSuiteSavings, StoredSuiteUsageRow } from './suite';

// The suite's stored rows as the product's views (docs/runtime/e2e-suites.md sections 10 and 13). Pure: no I/O, no clock. Structured
// fields only (the web writes the sentences), and a field the rows do not say is absent, never a default that reads as a fact.

/** What the page shows of an error: the Runtime already redacted it and cut it to the evidence limits. */
export const SUITE_ERROR_VIEW_MAX = 1_000;

const GROUP_OF: Record<ClassifiedTest['class'], RuntimeSuiteFailureGroup> = {
    regression: 'regression',
    pre_existing: 'pre_existing',
    pre_existing_changed: 'pre_existing',
    flaky: 'flaky',
    regression_unconfirmed: 'unclassified',
    regression_probable: 'unclassified',
    failed_unconfirmed: 'unclassified',
    infra: 'unclassified',
    unclassified: 'unclassified',
};
const GROUP_ORDER: RuntimeSuiteFailureGroup[] = ['regression', 'unclassified', 'pre_existing', 'flaky'];
const RED_FIRST_PASS = new Set(['failed', 'infra', 'not_run']);

const lastFailedError = (t: { attempts: Array<{ status: string; error?: string }> } | undefined): string | undefined => {
    const e = [...(t?.attempts ?? [])].reverse().find((a) => a.status === 'failed')?.error;
    return e ? e.slice(0, SUITE_ERROR_VIEW_MAX) : undefined;
};

/** The counts of several rows added up by reason; undefined when nothing was left out. */
function droppedTotals(rows: ReadonlyArray<Record<string, number> | undefined>): Record<string, number> | undefined {
    const total: Record<string, number> = {};
    for (const row of rows) for (const [reason, n] of Object.entries(row ?? {})) total[reason] = (total[reason] ?? 0) + n;
    return Object.keys(total).length ? total : undefined;
}

const testOf = (results: readonly StoredSuiteResultRecord[], phase: StoredSuiteResultRecord['phase'], spec: string, title: string) => results.find((r) => r.phase === phase && r.spec === spec)?.tests.find((t) => t.title === title);

/** The host that lists main's spec files (worker spec-lister LIST_HOST_SHARD); shards above the plan's re-run failures. */
const LIST_HOST_SHARD = 61;
const FIRST_PASS_STATUSES = new Set(['passed', 'failed', 'skipped', 'not_run', 'infra']);

function specRowsOf(first: Map<string, StoredSuiteResultRecord>, failures: readonly RuntimeSuiteFailureView[]): RuntimeSuiteSpecView[] {
    return [...first.values()]
        .map((r) => {
            const tests = r.tests.map((t) => ({ title: t.title, status: t.status, attempts: t.attempts.map((a) => a.status) }));
            const retried = r.status === 'passed' && tests.some((t) => t.attempts.includes('failed'));
            const group = failures.find((f) => f.spec === r.spec)?.group;
            const result = (retried ? 'flaky' : FIRST_PASS_STATUSES.has(r.status) ? r.status : 'infra') as RuntimeSuiteSpecView['result'];
            return { spec: r.spec, shard: r.shard, result, ...(group ? { group } : {}), durationMs: r.durationMs, tests, artifacts: r.artifacts.map((a) => a.name), ...(r.artifactsDropped ? { artifactsDropped: r.artifactsDropped } : {}) };
        })
        .sort((a, b) => a.spec.localeCompare(b.spec));
}

function hostTimesOf(s: StoredSuiteRun, planned: ReadonlySet<number>): RuntimeSuiteHostTimeView[] {
    const byShard = new Map<number, RuntimeSuiteHostTimeView>();
    const roleOf = (shard: number): RuntimeSuiteHostTimeView['role'] => (shard === LIST_HOST_SHARD ? 'list' : planned.has(shard) ? 'shard' : 'rerun');
    for (const h of s.hosts ?? []) byShard.set(h.shard, { shard: h.shard, role: roleOf(h.shard), requestedAt: h.requestedAt, ...(h.readyAt ? { readyAt: h.readyAt } : {}), ...(h.endedAt ? { endedAt: h.endedAt } : {}) });
    for (const sh of s.shards) {
        if (!sh.startedAt && !sh.finishedAt) continue;
        const t = byShard.get(sh.shard) ?? { shard: sh.shard, role: roleOf(sh.shard) };
        byShard.set(sh.shard, { ...t, ...(sh.startedAt ? { startedAt: sh.startedAt } : {}), ...(sh.finishedAt ? { finishedAt: sh.finishedAt } : {}) });
    }
    return [...byShard.values()].sort((a, b) => (a.requestedAt ?? a.startedAt ?? '').localeCompare(b.requestedAt ?? b.startedAt ?? '') || a.shard - b.shard);
}

export function runSuiteView(s: StoredSuiteRun): RuntimeSuiteRunView {
    const { run, results } = s;
    const first = new Map(results.filter((r) => r.phase === 'shard').map((r) => [r.spec, r]));
    const totals = { passed: 0, failed: 0, skipped: 0, notRun: 0 };
    for (const r of first.values()) {
        if (r.status === 'passed') totals.passed++;
        else if (r.status === 'failed') totals.failed++;
        else if (r.status === 'skipped') totals.skipped++;
        else totals.notRun++;
    }
    const selection = run.selection ?? { mode: 'full' as const, total: first.size };
    const reachedBy = selection.reachedBy ?? {};
    const reachedOf = (spec: string) => Object.entries(reachedBy).filter(([, specs]) => specs.includes(spec)).map(([file]) => file).sort();

    const failures: RuntimeSuiteFailureView[] = (run.classification?.tests ?? []).map((t) => {
        const prFirst = testOf(results, 'shard', t.spec, t.title);
        const prRerun = testOf(results, 'rerun_pr', t.spec, t.title);
        const mainRerun = testOf(results, 'rerun_main', t.spec, t.title);
        const tries = [...(prFirst?.attempts ?? []), ...(prRerun?.attempts ?? [])];
        const mainRan = results.some((r) => r.phase === 'rerun_main' && r.spec === t.spec);
        const artifacts = [...new Map(results.filter((r) => r.spec === t.spec).flatMap((r) => r.artifacts).map((a) => [a.key, a])).values()];
        const artifactsDropped = droppedTotals(results.filter((r) => r.spec === t.spec).map((r) => r.artifactsDropped));
        const error = lastFailedError(prRerun) ?? lastFailedError(prFirst);
        return {
            spec: t.spec,
            title: t.title,
            group: GROUP_OF[t.class],
            detail: t.class,
            ...(t.reason ? { reason: t.reason } : {}),
            ...(error ? { error } : {}),
            pr: { attempts: tries.length, failed: tries.filter((a) => a.status === 'failed').length },
            ...(mainRan
                ? { main: { sha: run.mainSha, outcome: (mainRerun ? (mainRerun.status === 'failed' ? 'failed' : 'passed') : 'not_run') as 'passed' | 'failed' | 'not_run', sameError: !!t.prSignature && t.prSignature === t.mainSignature } }
                : {}),
            reachedBy: reachedOf(t.spec),
            artifacts: artifacts.map((a) => ({ name: a.name, contentType: a.contentType, bytes: a.bytes })),
            ...(artifactsDropped ? { artifactsDropped } : {}),
        };
    });
    failures.sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group));
    // A spec no shard ran failed no test: it is in `totals.notRun`, not in a failure group (the suite's check says the same).
    const count = (g: RuntimeSuiteFailureGroup) => failures.filter((f) => f.group === g && f.reason !== 'not_run').length;

    const shards = s.shards
        .filter((sh) => sh.specs.length > 0 || sh.blocker)
        .map((sh) => {
            const rows = sh.specs.map((spec) => first.get(spec)).filter((r): r is StoredSuiteResultRecord => !!r);
            const ms = rows.reduce((n, r) => n + r.durationMs, 0);
            return {
                shard: sh.shard,
                specs: sh.specs.length,
                passed: rows.filter((r) => r.status === 'passed').length,
                failed: rows.filter((r) => r.status === 'failed').length,
                notRun: sh.specs.length - rows.filter((r) => r.status === 'passed' || r.status === 'failed' || r.status === 'skipped').length,
                specMs: rows.length ? ms : null,
                ...(sh.blocker ? { blocker: { kind: sh.blocker.kind, signature: sh.blocker.signature, message: sh.blocker.message } } : {}),
            };
        });
    const servicesDown = s.shards.flatMap((sh) => (sh.diagnostics ?? []).map(({ claimId: _claim, ...d }) => ({ shard: sh.shard, ...d })));
    const ended = run.finishedAt ? Date.parse(run.finishedAt) - Date.parse(run.requestedAt) : NaN;
    return {
        suiteRunId: run.suiteRunId,
        environmentId: run.environmentId,
        mode: run.mode === 'ci' ? 'ci' : 'run',
        state: run.state,
        requestedAt: run.requestedAt,
        ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
        ...(Number.isFinite(ended) && ended >= 0 ? { durationMs: ended } : {}),
        ...(run.prNumber !== undefined ? { prNumber: run.prNumber } : {}),
        ...(run.prSha ? { prSha: run.prSha } : {}),
        mainSha: run.mainSha,
        ...(run.mergeBase ? { mergeBase: run.mergeBase } : {}),
        ...(run.baselineSha ? { baselineSha: run.baselineSha } : {}),
        ...(run.quarantineDecisions ? { quarantineDecisions: run.quarantineDecisions } : {}),
        ...(run.baseDrift !== undefined ? { baseDrift: run.baseDrift } : {}),
        selection,
        specs: { ran: first.size, total: selection.total },
        totals,
        classes: { regression: count('regression'), preExisting: count('pre_existing'), flaky: count('flaky'), unclassified: count('unclassified') },
        ...(run.firstPassMs !== undefined && run.rerunMs !== undefined ? { machine: { firstPassMs: run.firstPassMs, rerunMs: run.rerunMs } } : {}),
        hosts: shards.filter((sh) => sh.specs > 0).length,
        shards,
        ...(servicesDown.length > 0 ? { servicesDown } : {}),
        failures,
        passed: [...first.values()].filter((r) => r.status === 'passed').map((r) => r.spec).sort(),
        specRows: specRowsOf(first, failures),
        hostTimes: hostTimesOf(s, new Set(s.shards.filter((sh) => sh.specs.length > 0).map((sh) => sh.shard))),
        canRetry: !!run.finishedAt && [...first.values()].some((r) => RED_FIRST_PASS.has(r.status)),
    };
}

/** The view's copy of the tuning hint union, held to the suite's own: a hint kind or field added there fails to compile here. */
const hintViews = (hints: readonly SuiteTuningHint[]): RuntimeSuiteTuningHintView[] => hints.map((h) => ({ ...h }));

export function environmentSuiteView(i: {
    environmentId: string;
    recipe?: {
        runner: string;
        specs: string;
        command: string;
        cwd?: string;
        results?: { junit?: string };
        shards?: number;
        gate: 'default' | 'strict';
        baseline: boolean;
        source?: 'repository' | 'environment';
        origin?: 'repository' | 'inferred' | 'submitted' | 'authored';
        tuning?: 'declared' | 'automatic';
        maxHosts?: number;
        batch?: { specs?: number; targetSeconds?: number };
        specTimeoutSeconds?: number;
        shardTimeoutSeconds?: number;
    };
    hints?: readonly SuiteTuningHint[];
    lastBaseline?: StoredBaselineSummary | null;
    baselineRequest?: StoredBaselineRequest | null;
    selection: StoredSelectionState;
    miss: StoredSelectionMiss | null;
    /** The environment's own switch (null: not set) and the deployment's default. */
    ci: { github?: boolean; policy?: SuiteCiPolicy | null; events?: SuiteCiEvent[] | null; setting: boolean | null; deployment: boolean };
}): RuntimeEnvironmentSuiteView {
    const byPerson = i.selection.off && i.selection.offBy === 'person';
    const braked = (i.selection.off && !byPerson) || i.selection.fullPrsLeft > 0;
    return {
        environmentId: i.environmentId,
        ...(i.recipe
            ? {
                  recipe: {
                      runner: i.recipe.runner,
                      specs: i.recipe.specs,
                      command: i.recipe.command,
                      ...(i.recipe.cwd ? { cwd: i.recipe.cwd } : {}),
                      ...(i.recipe.results?.junit ? { results: i.recipe.results.junit } : {}),
                      ...(i.recipe.shards !== undefined ? { shards: i.recipe.shards } : {}),
                      gate: i.recipe.gate,
                      baseline: i.recipe.baseline,
                      ...(i.recipe.source ? { source: i.recipe.source } : {}),
                      ...(i.recipe.origin ? { origin: i.recipe.origin } : {}),
                      ...(i.recipe.tuning ? { tuning: i.recipe.tuning } : {}),
                      ...(i.recipe.maxHosts !== undefined ? { maxHosts: i.recipe.maxHosts } : {}),
                      ...(i.recipe.batch ? { batch: { ...i.recipe.batch } } : {}),
                      ...(i.recipe.specTimeoutSeconds !== undefined ? { specTimeoutSeconds: i.recipe.specTimeoutSeconds } : {}),
                      ...(i.recipe.shardTimeoutSeconds !== undefined ? { shardTimeoutSeconds: i.recipe.shardTimeoutSeconds } : {}),
                  },
              }
            : {}),
        ...(i.recipe && i.hints?.length ? { hints: hintViews(i.hints) } : {}),
        ...(i.lastBaseline ? { lastBaseline: { ...i.lastBaseline } } : {}),
        ...(i.baselineRequest ? { baselineRequest: { ...i.baselineRequest } } : {}),
        selection: {
            enabled: !byPerson,
            ...(braked ? { brake: { off: i.selection.off && !byPerson, fullPrsLeft: i.selection.fullPrsLeft, ...(i.miss ? { miss: { prNumber: i.miss.prNumber, specs: [...i.miss.specs] } } : {}) } } : {}),
        },
        ci: { github: i.ci.github, enabled: i.ci.setting ?? i.ci.deployment, source: i.ci.setting === null ? 'deployment' : 'environment', ...(i.ci.policy ? { policy: i.ci.policy } : {}), ...(i.ci.events ? { events: i.ci.events } : {}) },
    };
}

const MIN_MS = 60_000;
const minutesOf = (ms: number) => Math.round(ms / MIN_MS);

/**
 * The month's suite lines, one per kind. PR counts the first passes of a Run and of CI mode; a re-run line counts the runs that had one,
 * with the time of their re-runs. A line whose runs never measured machine time says null, never zero.
 */
export function suiteUsageView(i: { rows: readonly StoredSuiteUsageRow[]; savings: StoredSuiteSavings | null }): RuntimeSuiteUsage {
    if (i.rows.length === 0) return { lines: [], unmeasuredRuns: 0 };
    const sum = (modes: readonly string[], pick: (r: StoredSuiteUsageRow) => number) => i.rows.filter((r) => modes.includes(r.mode)).reduce((n, r) => n + pick(r), 0);
    const unmeasured = (modes: readonly string[]) => sum(modes, (r) => r.unmeasured);
    const line = (kind: RuntimeSuiteUsageLine['kind'], modes: readonly string[], runs: number, ms: number): RuntimeSuiteUsageLine | null => {
        const total = sum(modes, (r) => r.runs);
        if (runs === 0 && total === 0) return null;
        const measured = kind === 'rerun' ? true : unmeasured(modes) < total;
        return { kind, runs, minutes: measured ? minutesOf(ms) : null };
    };
    const lines = [
        line('pr', ['run', 'ci'], sum(['run', 'ci'], (r) => r.runs), sum(['run', 'ci'], (r) => r.firstPassMs)),
        line('baseline', ['baseline'], sum(['baseline'], (r) => r.runs), sum(['baseline'], (r) => r.firstPassMs + r.rerunMs)),
        line('rerun', ['run', 'ci'], sum(['run', 'ci'], (r) => r.withRerun), sum(['run', 'ci'], (r) => r.rerunMs)),
        line('shadow', ['shadow'], sum(['shadow'], (r) => r.runs), sum(['shadow'], (r) => r.firstPassMs + r.rerunMs)),
    ].filter((l): l is RuntimeSuiteUsageLine => !!l && (l.runs > 0 || l.kind !== 'rerun'));
    return {
        lines,
        unmeasuredRuns: i.rows.reduce((n, r) => n + r.unmeasured, 0),
        ...(i.savings && i.savings.shadowedRuns > 0 && i.savings.savedMs > 0 ? { saved: { minutes: minutesOf(i.savings.savedMs), shadowedRuns: i.savings.shadowedRuns } } : {}),
    };
}
