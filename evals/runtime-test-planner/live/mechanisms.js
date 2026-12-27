// The counters of one planner run: did each mechanism the two changes touch
// act at all. A comparison where a mechanism never acted says nothing about
// it, whatever the outcomes are, and the report says so.
//
// Read the same way on every planner, from what production already emits:
// - stop rule: the planner's runs trace `force-finalize` (TestPlannerStopPolicy);
// - second reader: a run of the `-challenger` spec was asked; its reply was cut
//   when its last step ended for length (only a runner that reports the
//   finish reason says so: B; main's runner does not, so a cut shows there as
//   an unreadable reply), and the worker's `run.plan.step` log line for
//   `challenge_plan` names why it gave no answer (`no_room`: skipped for room,
//   only B tells it; main skips without a line, counted when a plan with
//   probes was submitted and no reader was asked);
// - plan: each answer of the client, `planned` or `no_plan`;
// - `$.json` capture paths: written in a tool call's input, refused in a
//   tool's answer (PR 3228's refusal), and left in the final plan.
const JSON_PATH = /"\$\.json(?![A-Za-z0-9_$])/g;
const REFUSED = /reads a key named json/;

function newCounters() {
    return {
        stopRule: 0,
        stopReasons: [],
        readerAsked: 0,
        readerCut: 0,
        readerSkippedLogged: 0,
        readerSkippedSilent: 0,
        readerFailures: {},
        readerAnsweredWhileFinalizing: 0,
        planned: 0,
        noPlan: 0,
        jsonPathWritten: 0,
        jsonPathRefused: 0,
        jsonPathInPlan: 0,
    };
}

/** A run of the agent runner finished: `spec` its spec, `result` what run() answered. */
function onRunnerResult(n, spec, result) {
    if (String(spec?.id ?? '').endsWith('-challenger')) {
        n.readerAsked++;
        if (result?.steps?.at(-1)?.finishReason === 'length') n.readerCut++;
    }
    for (const e of result?.trace ?? []) {
        if (e.kind === 'force-finalize') {
            n.stopRule++;
            n.stopReasons.push(e.detail?.reason ?? 'unknown');
        }
    }
}

/** A tool call: its input and answer, as the runner handed and got them. */
function onToolCall(n, input, output) {
    n.jsonPathWritten += (JSON.stringify(input ?? null).match(JSON_PATH) ?? []).length;
    if (REFUSED.test(JSON.stringify(output ?? null))) n.jsonPathRefused++;
}

/**
 * A line of the worker client's log. Every planner logs the second reader's
 * end as a `challenge_plan` step with `finalizing` (the stop rule had fired
 * before it read) and, when it failed, `isError` and `reason`.
 */
function onLogLine(n, fields) {
    if (fields?.msg !== 'run.plan.step' || fields.tool !== 'challenge_plan') return;
    if (!fields.isError && !fields.reason) {
        if (fields.finalizing) n.readerAnsweredWhileFinalizing++;
        return;
    }
    if (!fields.reason) return;
    if (fields.reason === 'no_room') n.readerSkippedLogged++;
    else n.readerFailures[fields.reason] = (n.readerFailures[fields.reason] ?? 0) + 1;
}

/** An answer of the planner client, and the plan the run ended with. */
function onAnswer(n, answer) {
    if (answer?.status === 'planned') n.planned++;
    else n.noPlan++;
}

function onFinalPlan(n, plan) {
    n.jsonPathInPlan = (JSON.stringify(plan?.probes ?? []).match(JSON_PATH) ?? []).length;
    if ((plan?.probes ?? []).length && n.planned && !n.readerAsked && !n.readerSkippedLogged) n.readerSkippedSilent = 1;
}

/** What one run's counters say, as yes or no per mechanism: the report counts runs, never events. */
function actedIn(c = newCounters()) {
    return {
        stopRule: c.stopRule > 0,
        readerAsked: c.readerAsked > 0,
        readerCut: c.readerCut > 0 || (c.readerFailures ?? {}).cut > 0,
        readerSkipped: c.readerSkippedLogged > 0 || c.readerSkippedSilent > 0,
        // The second reader read the plan and answered after the stop rule had fired (its log line says
        // `finalizing`): a reader that answered first and a stop rule that fired later do not count.
        readerAnsweredAfterStop: c.readerAnsweredWhileFinalizing > 0 && !c.readerCut,
        planned: c.planned > 0,
        noPlan: c.noPlan > 0,
        jsonPathWritten: c.jsonPathWritten > 0,
        jsonPathRefused: c.jsonPathRefused > 0,
        jsonPathInPlan: c.jsonPathInPlan > 0,
    };
}

const MECHANISMS = ['stopRule', 'readerAsked', 'readerCut', 'readerSkipped', 'readerAnsweredAfterStop', 'planned', 'noPlan', 'jsonPathWritten', 'jsonPathRefused', 'jsonPathInPlan'];

/**
 * Runs in which each mechanism acted, per planner and case, and per case what
 * never acted in any planner's run: the comparison of that case proves
 * nothing about it.
 */
function mechanismReport(runs) {
    const byPlanner = {};
    const byCase = {};
    for (const r of runs) {
        if (r.bootFailure) continue;
        const acted = actedIn(r.counters);
        const cell = ((byPlanner[r.planner] ??= {})[r.case] ??= { runs: 0, ...Object.fromEntries(MECHANISMS.map((m) => [m, 0])) });
        const any = (byCase[r.case] ??= Object.fromEntries(MECHANISMS.map((m) => [m, 0])));
        cell.runs++;
        for (const m of MECHANISMS) {
            if (acted[m]) {
                cell[m]++;
                any[m]++;
            }
        }
    }
    const provesNothingAbout = {};
    for (const [c, any] of Object.entries(byCase)) {
        const silent = [];
        if (!any.stopRule) silent.push('stop rule (never fired)');
        if (!any.readerSkipped && !any.readerCut) silent.push('second reader skip or cut (never happened)');
        if (!any.jsonPathWritten && !any.jsonPathRefused) silent.push('`$.json` capture path (never written)');
        if (!any.noPlan) silent.push('no_plan (every run submitted a plan)');
        provesNothingAbout[c] = silent;
    }
    return { byPlanner, provesNothingAbout };
}

module.exports = { newCounters, onRunnerResult, onToolCall, onLogLine, onAnswer, onFinalPlan, actedIn, mechanismReport, MECHANISMS };
