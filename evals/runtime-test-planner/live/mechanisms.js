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

/** A line of the worker client's log. */
function onLogLine(n, fields) {
    if (fields?.msg !== 'run.plan.step' || fields.tool !== 'challenge_plan' || !fields.reason) return;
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

/** Totals per mechanism over runs, and which never acted. */
function mechanismReport(runs) {
    const total = newCounters();
    for (const r of runs) {
        for (const [k, v] of Object.entries(r.counters ?? {})) {
            if (typeof v === 'number') total[k] += v;
            else if (Array.isArray(v)) total[k].push(...v);
            else for (const [rk, rv] of Object.entries(v)) total[k][rk] = (total[k][rk] ?? 0) + rv;
        }
    }
    const silent = [];
    if (!total.stopRule) silent.push('stop rule (never fired)');
    if (!total.readerSkippedLogged && !total.readerSkippedSilent && !total.readerCut) silent.push('second reader skip or cut (never happened)');
    if (!total.jsonPathWritten && !total.jsonPathRefused) silent.push('`$.json` capture path (never written)');
    if (!total.noPlan) silent.push('no_plan (every run submitted a plan)');
    return { total, provesNothingAbout: silent };
}

module.exports = { newCounters, onRunnerResult, onToolCall, onLogLine, onAnswer, onFinalPlan, mechanismReport };
