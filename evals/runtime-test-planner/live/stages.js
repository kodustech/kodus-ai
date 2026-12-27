// The staged plan to compare planners, and the rule each stage ends with.
//
// Each stage names its cases, notes group, planners and repeats. `live.js
// --stage=<name>` runs it, keeps its runs in the stages directory, and
// prints what its rule says: STOP (not measured, or failed), CONTINUE (the
// next stage to run), PASS or FAIL. A later stage reads the runs of the
// stages it needs from that directory. The criteria are fixed here before
// any model run (README "Staged plan").
//
// Two rules hold everywhere:
// - Margin: a no-regression check allows the branch 1 run of 3 below main
//   (two equal planners differ by one run often; by two, rarely).
// - Floor: a pair is "not measured" when neither planner caught its bug case,
//   or neither tested its clean case clean: 0 = 0 decides nothing.
// Each change is decided on its own mechanism: capture-path on `$.json`
// left in final plans and the catch that needs the token; room-to-fix on its
// second reader after the stop rule and the routes compared within budget.
const { median } = require('./scoring');
const { actedIn } = require('./mechanisms');

const BASELINE = 'main';
const MARGIN = 1;

const STAGES = {
    'capture-1': {
        why: 'Does the $.json path act on main? main writes it into a final plan and then misses.',
        cases: ['scopes-teamid-inverted'], group: 'blind', planners: ['main'], repeats: 3,
    },
    'capture-2': {
        why: 'capture-path on the same case: no $.json path left, and the bug caught.',
        cases: ['scopes-teamid-inverted'], group: 'blind', planners: ['capture-path'], repeats: 3, needs: ['capture-1'],
    },
    'capture-3': {
        why: 'The clean case of the pair: capture-path no worse than main.',
        cases: ['scopes-refactor'], group: 'blind', planners: ['main', 'capture-path'], repeats: 3,
    },
    'room-1': {
        why: 'Pilot: does the six-file case reach the stop rule at all?',
        cases: ['many-files-refactor'], group: 'blind', planners: ['main', 'room-to-fix'], repeats: 1,
    },
    'room-2': {
        why: 'Both six-file cases, 3 runs per planner with the pilot: the reader after the stop rule, routes compared, the catch.',
        cases: ['many-files-login-inverted', 'many-files-refactor'], group: 'blind', planners: ['main', 'room-to-fix'],
        repeats: { 'many-files-login-inverted': 3, 'many-files-refactor': 2 }, needs: ['room-1'],
    },
    controls: {
        why: 'Sign-in cases no change claims: each branch no worse than main.',
        cases: ['login-inverted', 'login-refactor'], group: 'blind', planners: ['main', 'room-to-fix', 'capture-path'], repeats: 3,
    },
    'full-1': {
        why: 'Optional: with the notes as they ship, does main still leave a $.json path?',
        cases: ['scopes-teamid-inverted'], group: 'full', planners: ['main'], repeats: 3,
    },
    'full-2': {
        why: 'Optional: capture-path on the shipped notes, when main still left one.',
        cases: ['scopes-teamid-inverted'], group: 'full', planners: ['capture-path'], repeats: 3, needs: ['full-1'],
    },
};

const repeatsOf = (stage, caseId) => (typeof stage.repeats === 'number' ? stage.repeats : stage.repeats[caseId]);

/**
 * The planners a case is run with outside a stage (cases.json `compares`):
 * the baseline always, a planner named after a comparison only on the cases
 * that name it (or `all`), and a planner named after none on every case.
 */
function plannersFor(c, planners, cases, baseline = BASELINE) {
    const known = new Set(cases.flatMap((x) => x.compares ?? []).filter((k) => k !== 'all'));
    const compares = c.compares ?? ['all'];
    return planners.filter((p) => p.name === baseline || compares.includes('all') || compares.includes(p.name) || !known.has(p.name));
}

/** What a stage rule reads of one planner on one case. */
function stats(rows, planner, caseId) {
    const runs = rows.filter((r) => r.planner === planner && r.case === caseId);
    const ok = runs.filter((r) => !r.bootFailure);
    const count = (f) => ok.filter(f).length;
    const acted = (m) => count((r) => actedIn(r.counters)[m]);
    return {
        runs: ok.length,
        bootFailures: runs.length - ok.length,
        caught: count((r) => r.outcome.result === 'caught'),
        testedClean: count((r) => r.outcome.result === 'tested_clean'),
        falseFinding: count((r) => r.outcome.result === 'false_finding'),
        jsonInPlan: acted('jsonPathInPlan'),
        stopRule: acted('stopRule'),
        readerCut: acted('readerCut'),
        readerAnsweredAfterStop: acted('readerAnsweredAfterStop'),
        stopAndReaderAsked: count((r) => actedIn(r.counters).stopRule && actedIn(r.counters).readerAsked),
        jsonWritten: acted('jsonPathWritten'),
        medianCompared: median(ok.map((r) => r.outcome.coverage?.compared ?? 0)),
        changedRoutes: Math.max(0, ...ok.map((r) => r.outcome.coverage?.changed ?? 0)),
    };
}

const stop = (why) => ({ verdict: 'STOP', why });
const notMeasured = (why) => ({ verdict: 'STOP', notMeasured: true, why: `not measured: ${why}` });
const go = (next, why) => ({ verdict: 'CONTINUE', next, why });

/**
 * Why a run failed for a cause outside the planner, or undefined: an error the
 * plan never returned from (a provider status, the network, the worker's RPC),
 * a model call that failed, or a run that never reached the model. Such a run
 * says nothing about a planner, and the stage stops at the first one.
 */
function outsideCause(r) {
    if (r.bootFailure) return undefined;
    const failed = String(r.failed ?? '');
    if (failed.startsWith('error:')) return failed;
    if (/model call failed/.test(failed)) return failed;
    if (r.providerStatus) return `the provider answered ${r.providerStatus}`;
    if (r.model && !(r.tokens?.budget > 0)) return 'the model was never reached (0 tokens spent)';
    return undefined;
}

/** A stage with a run failed outside the planner stops, not measured, with the first cause. */
function failedOutside(rows) {
    const hit = rows.find((r) => outsideCause(r));
    return hit ? notMeasured(`a run failed outside the planner (${hit.planner} on ${hit.case} #${hit.repeat}: ${outsideCause(hit)}); fix the cause and run the stage again`) : undefined;
}

/** A stage that lost a boot is run again before anything is read from it. */
function bootLost(rows) {
    const lost = rows.filter((r) => r.bootFailure);
    return lost.length ? notMeasured(`${lost.length} run(s) lost to a boot failure; run the stage again`) : undefined;
}

/** capture-2 and full-2: no `$.json` left, caught in 2 of 3 or more, and above main unless main caught every run. */
function captureRule(main, branch, nextIfPass) {
    if (!main.caught && !branch.caught) return notMeasured('neither planner caught the bug');
    const checks = [
        [branch.jsonInPlan === 0, `$.json left in ${branch.jsonInPlan} final plan(s)`],
        [branch.caught >= 2, `caught ${branch.caught}/${branch.runs}, under 2`],
        [branch.caught > main.caught || (main.caught === main.runs && branch.caught === branch.runs), `caught ${branch.caught}, not above main's ${main.caught}`],
    ];
    const failed = checks.filter(([ok]) => !ok).map(([, why]) => why);
    if (failed.length) return { verdict: 'FAIL', why: failed.join('; ') };
    return nextIfPass ? { verdict: 'PASS', next: nextIfPass, why: `caught ${branch.caught}/${branch.runs} against main's ${main.caught}/${main.runs}, no $.json left` } : { verdict: 'PASS', why: `caught ${branch.caught}/${branch.runs} against main's ${main.caught}/${main.runs}, no $.json left` };
}

/**
 * No worse than main by more than MARGIN on a bug case (caught) or a clean one
 * (tested clean, false findings), and never at 0 itself: the margin does not
 * let a branch that caught nothing, or tested nothing clean, pass.
 */
function noRegression(main, branch, acts) {
    if (acts) {
        if (!branch.caught) return `caught 0/${branch.runs}`;
        return branch.caught >= main.caught - MARGIN ? undefined : `caught ${branch.caught} against main's ${main.caught}`;
    }
    const out = [];
    if (!branch.testedClean) out.push(`tested clean 0/${branch.runs}`);
    if (branch.testedClean < main.testedClean - MARGIN) out.push(`tested clean ${branch.testedClean} against main's ${main.testedClean}`);
    if (branch.falseFinding > main.falseFinding + MARGIN) out.push(`false findings ${branch.falseFinding} against main's ${main.falseFinding}`);
    return out.length ? out.join('; ') : undefined;
}

const DECIDE = {
    'capture-1': (rows) => {
        const m = stats(rows, 'main', 'scopes-teamid-inverted');
        // capture-path refuses a $.json path: without one written by main, it has nothing to refuse.
        if (!m.jsonInPlan && !m.jsonWritten) return notMeasured(`main wrote no $.json path in any run (caught ${m.caught}/${m.runs}): the mechanism does not act`);
        if (!m.jsonInPlan && m.caught === m.runs) return notMeasured(`main left no $.json path in a final plan and caught ${m.caught}/${m.runs}: the mechanism does not act`);
        return go('capture-2', `main wrote $.json in ${m.jsonWritten} run(s), left it in ${m.jsonInPlan} final plan(s), and caught ${m.caught}/${m.runs}`);
    },
    'capture-2': (rows) => {
        const out = captureRule(stats(rows, 'main', 'scopes-teamid-inverted'), stats(rows, 'capture-path', 'scopes-teamid-inverted'), 'capture-3');
        return out.verdict === 'PASS' ? { ...out, verdict: 'CONTINUE' } : out;
    },
    'capture-3': (rows) => {
        const m = stats(rows, 'main', 'scopes-refactor');
        const b = stats(rows, 'capture-path', 'scopes-refactor');
        if (!m.testedClean && !b.testedClean) return notMeasured('neither planner tested the clean case clean');
        const why = noRegression(m, b, false);
        return why ? { verdict: 'FAIL', why } : { verdict: 'PASS', why: `tested clean ${b.testedClean}/${b.runs} against main's ${m.testedClean}/${m.runs}, false findings ${b.falseFinding} against ${m.falseFinding}` };
    },
    'room-1': (rows) => {
        const fired = stats(rows, 'main', 'many-files-refactor').stopRule + stats(rows, 'room-to-fix', 'many-files-refactor').stopRule;
        if (!fired) return notMeasured('the stop rule fired in neither pilot run: the case does not stress the budget and must be redesigned');
        return go('room-2', `the stop rule fired in ${fired} of 2 pilot runs`);
    },
    'room-2': (rows) => {
        const [mb, rb] = ['main', 'room-to-fix'].map((p) => stats(rows, p, 'many-files-login-inverted'));
        const [mc, rc] = ['main', 'room-to-fix'].map((p) => stats(rows, p, 'many-files-refactor'));
        if (!mb.caught && !rb.caught) return notMeasured('neither planner caught the six-file bug');
        if (!mc.testedClean && !rc.testedClean) return notMeasured('neither planner tested the six-file clean case clean');
        // Tested clean on one route of six says little: the pair decides only when a planner compared half the changed routes.
        const half = Math.ceil(Math.max(mc.changedRoutes, rc.changedRoutes) / 2);
        if (Math.max(mc.medianCompared ?? 0, rc.medianCompared ?? 0) < half) return notMeasured(`neither planner compared ${half} of the ${Math.max(mc.changedRoutes, rc.changedRoutes)} changed routes (median ${mc.medianCompared} main, ${rc.medianCompared} room-to-fix)`);
        const stopAndAsked = mb.stopAndReaderAsked + rb.stopAndReaderAsked + mc.stopAndReaderAsked + rc.stopAndReaderAsked;
        if (!stopAndAsked) return notMeasured('in no run of either planner did the stop rule fire with the reader asked: 0 against 0 says nothing about the reader');
        const reader = (x, y) => x.readerAnsweredAfterStop + y.readerAnsweredAfterStop;
        const checks = [
            [rb.readerCut + rc.readerCut === 0, `its reader was cut in ${rb.readerCut + rc.readerCut} run(s)`],
            [reader(rb, rc) >= reader(mb, mc), `its reader answered after the stop rule in ${reader(rb, rc)} run(s), main's in ${reader(mb, mc)}`],
            [(rc.medianCompared ?? 0) >= (mc.medianCompared ?? 0) - 1, `median routes compared ${rc.medianCompared} against main's ${mc.medianCompared}`],
            [!noRegression(mb, rb, true), noRegression(mb, rb, true)],
            [rc.testedClean > 0, `tested clean 0/${rc.runs}`],
        ];
        const failed = checks.filter(([ok]) => !ok).map(([, why]) => why);
        return failed.length ? { verdict: 'FAIL', why: failed.join('; ') } : { verdict: 'PASS', why: `reader answered after the stop rule in ${reader(rb, rc)} run(s) (main ${reader(mb, mc)}), median routes compared ${rc.medianCompared} (main ${mc.medianCompared}), caught ${rb.caught} (main ${mb.caught})` };
    },
    controls: (rows) => {
        const lines = [];
        let worst = 'PASS';
        for (const branch of ['room-to-fix', 'capture-path']) {
            const bug = [stats(rows, 'main', 'login-inverted'), stats(rows, branch, 'login-inverted')];
            const clean = [stats(rows, 'main', 'login-refactor'), stats(rows, branch, 'login-refactor')];
            if (!bug[0].caught && !bug[1].caught) {
                lines.push(`${branch}: not measured: neither planner caught login-inverted`);
                worst = worst === 'FAIL' ? worst : 'STOP';
                continue;
            }
            if (!clean[0].testedClean && !clean[1].testedClean) {
                lines.push(`${branch}: not measured: neither planner tested login-refactor clean`);
                worst = worst === 'FAIL' ? worst : 'STOP';
                continue;
            }
            const why = [noRegression(bug[0], bug[1], true), noRegression(clean[0], clean[1], false)].filter(Boolean);
            if (why.length) worst = 'FAIL';
            lines.push(`${branch}: ${why.length ? `FAIL (${why.join('; ')})` : 'PASS'}`);
        }
        return { verdict: worst, ...(worst === 'STOP' ? { notMeasured: true } : {}), why: lines.join(' · ') };
    },
    'full-1': (rows) => {
        const m = stats(rows, 'main', 'scopes-teamid-inverted');
        if (!m.jsonInPlan) return stop(`main left no $.json path in a final plan on the shipped notes (caught ${m.caught}/${m.runs}): the notes alone keep it out; full-2 is not needed`);
        return go('full-2', `main left $.json in ${m.jsonInPlan} final plan(s) on the shipped notes`);
    },
    'full-2': (rows) => captureRule(stats(rows, 'main', 'scopes-teamid-inverted'), stats(rows, 'capture-path', 'scopes-teamid-inverted')),
};

/** The rule of `stage` on its runs and those of the stages it needs. */
function decideStage(stage, rows) {
    const own = rows.filter((r) => r.stage === stage);
    return failedOutside(own) ?? bootLost(own) ?? DECIDE[stage](rows);
}

module.exports = { STAGES, BASELINE, MARGIN, repeatsOf, plannersFor, stats, decideStage, outsideCause };
