#!/usr/bin/env node
// security-scan: production's scan engine (libs/security-scan/application/
// security-scan-engine.ts, the same SecurityScanEngine.run the job runs) over
// real repositories at a commit with published vulnerabilities (VulnGym,
// vulngym-cases.json), on the org's model route and production's sandbox, with
// the same spend meter the job uses. It scores what the engine returns, which
// is what the job stores as Kody Issues.
//
//   node evals/security-scan/run.js [--model=<tier-0 id>] [--cases=<id,...>]
//     [--budget=<usd per case>] [--sandbox=local|e2b] [--concurrency=N]
//     [--output=<result.json>] [--gate] [--only-class=<class>]
//   node evals/security-scan/run.js --model=eval-fake --set=wiring   (the wiring smoke: no keys)
//   node evals/security-scan/run.js --rescore=<result.json> [--output=…] [--gate]
//     (re-reads a saved run with the current adjudications.json, no model call)
//
// A finding matches an advisory when it is of the advisory's class and in a
// file of the advisory's path (the vulnerable operation, the entry point or a
// step between) within 15 lines of it. Findings that match none are written out for a
// person to judge (adjudications.json); precision counts only judged findings.
//
// Exit: 0 pass, 1 below a floor (--gate), 2 did not measure (evals/README.md).
const fs = require('fs');
const path = require('path');

// scan-repo imports production's LLM layer, whose crypto module reads this
// at import time. CI has no .env; install the eval-only key before that import.
if (!process.env.API_CRYPTO_KEY) process.env.API_CRYPTO_KEY = '0'.repeat(64);

const { evalQuestion, resultProblems } = require('../shared/eval-result');
const { countTokens, tokensUsed, registerTs } = require('../shared/eval-kit');
const { orgRouteOrExit } = require('../shared/model-route');
const { pricingResolver, scanRepository } = require('./scan-repo');
const { runProvenance, scoringProvenance } = require('./provenance');
let measurement;

registerTs();
countTokens();

const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
        const m = a.match(/^--([^=]+)(?:=(.*))?$/);
        return m ? [m[1], m[2] ?? true] : [a, true];
    }),
);
const MODEL = args.model || 'deepseek-v4-flash@fireworks';
const BUDGET_USD = Number(args.budget || (args.set === 'decoys' ? 1 : 3));
const SANDBOX = args.sandbox === 'e2b' ? 'e2b' : 'local';
const CONCURRENCY = Math.max(1, Number(args.concurrency || 2));
// `--only-class=<class>`: the planner's plan, but only this class's agents run.
const ONLY_CLASS = args['only-class'] || undefined;
let runSettings = { model: MODEL, budgetUsd: BUDGET_USD, sandbox: SANDBOX };
const OUT = args.output || path.join(__dirname, '..', 'results', `security-scan-${MODEL.replace(/[^\w.-]/g, '_')}.json`);

const DATA = require('./vulngym-cases.json');
const TARGETS = require('./targets.json');
const ADJUDICATIONS = fs.existsSync(path.join(__dirname, 'adjudications.json'))
    ? require('./adjudications.json')
    : {};

const { findingKey, assignAdvisories, scoreDecoys, skippedRealSpots, judgmentFor } = require('./scoring');
const DECOYS = require('./decoys');
// These are the files loaded for this run, even if a developer edits them
// while a long measurement is still running.
const scoringAtStart = scoringProvenance();
const abort = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => abort.abort(new Error(`Measurement interrupted by ${signal}`)));
}

async function runCase(c, route, pricing) {
    const startedAt = Date.now();
    {
        abort.signal.throwIfAborted();
        const { result, shipped, spend } = await scanRepository({ c, route, pricing, budgetUsd: BUDGET_USD, sandbox: SANDBOX, signal: abort.signal, onlyClass: ONLY_CLASS });
        const inScope = c.advisories.filter((a) => a.class);
        // A decoy hit is counted on its own and never judged as an off-list finding.
        const scored = c.decoys ? scoreDecoys(shipped, c.advisories, c.decoys) : { ...assignAdvisories(shipped, c.advisories), decoyOf: [] };
        const { assignments, consumed, decoyOf } = scored;
        const found = inScope.filter(a => consumed.has(a));
        const offList = shipped.filter((f, i) => !assignments[i] && !decoyOf[i]);
        const judged = offList.map((f) => ({ finding: f, verdict: judgmentFor(c.id, f, ADJUDICATIONS) }));
        const listed = shipped.length - offList.length;
        const judgedReal = judged.filter((j) => j.verdict === 'real').length;
        const judgedFalse = judged.filter((j) => j.verdict === 'false').length;

        return {
            id: c.id,
            language: c.language,
            ...(c.expectedFindings !== undefined ? { expectedFindings: c.expectedFindings } : {}),
            runtime: result.runtime,
            checks: c.expectedFindings === 0 ? `Does the scan of ${c.repo}${c.commit ? `@${c.commit}` : ''} avoid reporting security findings on this negative control?` : `Of ${inScope.length} published ${inScope.length === 1 ? 'vulnerability' : 'vulnerabilities'} in ${c.repo}${c.commit ? `@${c.commit.slice(0, 8)}` : ''}, how many does a scan capped at $${BUDGET_USD} report?`,
            hits: found.length,
            total: inScope.length,
            ...(c.decoys ? {
                family: c.family,
                decoys: { total: c.decoys.length, hits: shipped.map((f, i) => decoyOf[i] ? { id: decoyOf[i].id, key: findingKey(c.id, f) } : null).filter(Boolean) },
                skippedReal: skippedRealSpots(c.advisories, result.examinedFiles).map(a => a.id),
            } : {}),
            // A miss in a file no unit reached is the budget's or the map's; a
            // miss in an examined file is the lens's.
            detail: inScope.map((a) => {
                const files = new Set(a.locations.map((l) => l.file));
                const touching = result.units.filter((u) => files.has(u.file) || u.relatedFiles.some((f) => files.has(f)));
                const rank = touching.length ? result.units.indexOf(touching[0]) : -1;
                return {
                    what: `${a.id} (${a.class}) ${a.title}`.slice(0, 200),
                    ok: found.includes(a),
                    vulnerabilityClass: a.class,
                    examined: result.examinedFiles.some((f) => files.has(f)),
                    // A unit reached the file, but did its lenses include the advisory's class?
                    classPlanned: touching.some((u) => u.classes.includes(a.class)),
                    planRank: rank < 0 ? null : rank,
                };
            }),
            precision: { listed, judgedReal, judgedFalse, unjudged: judged.length - judgedReal - judgedFalse },
            rawFindings: result.findings.length,
            findings: shipped.map((f, i) => ({
                key: findingKey(c.id, f),
                matched: !!assignments[i],
                ...(decoyOf[i] ? { decoy: decoyOf[i].id } : {}),
                verdict: assignments[i] || decoyOf[i] ? null : (judgmentFor(c.id, f, ADJUDICATIONS) ?? null),
                class: f.vulnerabilityClass,
                // The weakness the finding names, which files it under its
                // class: kept so a misfiled finding can be read offline.
                cwe: f.cwe,
                severity: f.severity,
                file: f.filePath,
                lines: [f.startLine, f.endLine],
                symbol: f.symbol,
                title: f.title,
                description: f.description,
                reproduction: f.reproduction ? { executed: f.reproduction.executed, reproduced: f.reproduction.reproduced } : undefined,
            })),
            surface: { errors: result.surfaceErrors ?? [] },
            ...(ONLY_CLASS ? { onlyClass: ONLY_CLASS, plannedFiles: result.planned.filter((u) => u.classes.includes(ONLY_CLASS)).map((u) => u.file) } : {}),
            coverage: {
                modelCalls: result.modelCalls,
                units: result.units.length,
                done: result.progress.filter((p) => p.state === 'done').length,
                failed: result.progress.filter((p) => p.state === 'failed').length,
                skippedByBudget: result.progress.filter((p) => p.state === 'skipped_budget').length,
                stoppedByBudget: result.stoppedByBudget,
            },
            spend,
            requestFailures: result.requestFailures,
            ms: Date.now() - startedAt,
        };
    }
}

async function pool(items, n, fn) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(
        Array.from({ length: Math.min(n, items.length) }, async () => {
            while (next < items.length) {
                const i = next++;
                out[i] = await fn(items[i]);
            }
        }),
    );
    return out;
}

/** Precision over the findings a person (or the dataset) has judged. */
function precisionOf(cases) {
    const p = cases.reduce(
        (acc, c) => ({
            listed: acc.listed + c.precision.listed,
            real: acc.real + c.precision.judgedReal,
            falseCount: acc.falseCount + c.precision.judgedFalse,
            unjudged: acc.unjudged + c.precision.unjudged,
        }),
        { listed: 0, real: 0, falseCount: 0, unjudged: 0 },
    );
    const judged = p.listed + p.real + p.falseCount;
    return { ...p, judged, value: judged ? (p.listed + p.real) / judged : null };
}

/**
 * Re-reads a saved result with the current matcher and adjudications, no
 * model call.
 */
function rescore(file) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const c of saved.cases) {
        const known = [...DATA.cases, ...require('./llm-cases.json').cases, ...require('./rule-cases.json').cases, ...require('./breach-cases.json').cases, ...DECOYS.loadCases()].find((k) => k.id === c.id);
        if (known) {
            const asFinding = (f) => ({ vulnerabilityClass: f.class, cwe: f.cwe, filePath: f.file, startLine: f.lines[0], endLine: f.lines[1], severity: f.severity });
            const scored = known.decoys ? scoreDecoys(c.findings.map(asFinding), known.advisories, known.decoys) : { ...assignAdvisories(c.findings.map(asFinding), known.advisories), decoyOf: [] };
            const { assignments, consumed, decoyOf } = scored;
            c.findings.forEach((f, i) => { f.matched = !!assignments[i]; if (decoyOf[i]) f.decoy = decoyOf[i].id; else delete f.decoy; });
            if (known.decoys) c.decoys = { total: known.decoys.length, hits: c.findings.map(f => f.decoy ? { id: f.decoy, key: f.key } : null).filter(Boolean) };
            const inScope = known.advisories.filter(a => a.class);
            c.hits = inScope.filter(a => consumed.has(a)).length;
            for (const d of c.detail ?? []) {
                const a = inScope.find(x => d.what.startsWith(`${x.id} `));
                if (a) d.ok = consumed.has(a);
            }
        }
        let judgedReal = 0;
        let judgedFalse = 0;
        let unjudged = 0;
        for (const f of c.findings) {
            f.key = findingKey(c.id, { vulnerabilityClass: f.class, filePath: f.file, symbol: f.symbol, startLine: f.lines?.[0] });
            f.verdict = f.matched || f.decoy ? null : (judgmentFor(c.id, f, ADJUDICATIONS) ?? null);
            if (f.matched || f.decoy) continue;
            if (f.verdict === 'real') judgedReal++;
            else if (f.verdict === 'false') judgedFalse++;
            else unjudged++;
        }
        c.precision = { listed: c.findings.filter((f) => f.matched).length, judgedReal, judgedFalse, unjudged };
    }
    return saved;
}

async function main() {
    if (args.compare) {
        // Two arms of saved runs (3 or more repeats each): free, no model.
        const read = (list) => String(list).split(',').map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
        if (!args.against) throw new Error('--compare=<run.json,...> needs --against=<run.json,...>');
        const diff = DECOYS.compareArms(read(args.compare), read(args.against));
        console.log(DECOYS.formatCompare(diff));
        process.exit(diff.exit);
    }
    if (args.rescore) {
        const saved = rescore(args.rescore);
        runSettings = { model: saved.model, budgetUsd: saved.budgetUsd, sandbox: saved.sandbox };
        measurement = saved.provenance ?? { engineCommit: null, note: 'Original run did not record provenance.' };
        return report(saved.cases, saved.infra?.errors ?? [], saved.cases.length, saved.tokens);
    }
    const route = orgRouteOrExit(MODEL);
    const pricing = pricingResolver();
    const controls = require('./clean-controls.json').cases;
    // `--set=llm`: the AI features lens's written cases; `--set=llm-twins` and
    // `--set=llm-vulnerable` split them so `--gate` reads one kind at a time.
    const llm = require('./llm-cases.json').cases;
    // `--set=rules`: the rule-abuse lens's, split the same way. The lens is
    // only planned with its switch on, so the set turns it on.
    const rules = require('./rule-cases.json').cases;
    if (String(args.set ?? '').startsWith('rules')) process.env.API_SECURITY_SCAN_RULE_ABUSE = 'true';
    const decoyCases = args.set === 'decoys' ? DECOYS.loadCases() : [];
    if (args.set === 'decoys') {
        const problems = DECOYS.caseProblems(decoyCases);
        if (problems.length) throw new Error(`decoys-cases.json: ${problems.join('; ')}`);
        DECOYS.decoyTargets(TARGETS);
        const pending = DECOYS.pendingSecondReview(decoyCases);
        if (pending) console.error(`note: ${pending} decoy(s) still wait for a second reviewer`);
    }
    const all = args.set === 'decoys' ? decoyCases : args.set === 'wiring' ? [require('./wiring-case')] : args.set === 'negative' ? controls : args.set === 'all' ? [...DATA.cases, ...controls]
        : args.set === 'rules' ? rules : args.set === 'rules-twins' ? rules.filter(c => c.expectedFindings === 0) : args.set === 'rules-vulnerable' ? rules.filter(c => c.expectedFindings === undefined)
        : args.set === 'breach' ? require('./breach-cases.json').cases : args.set === 'llm' ? llm : args.set === 'llm-twins' ? llm.filter(c => c.expectedFindings === 0) : args.set === 'llm-vulnerable' ? llm.filter(c => c.expectedFindings === undefined) : DATA.cases;
    const datasets = args.set === 'decoys' ? ['decoys-cases.json'] : args.set === 'all' ? ['vulngym-cases.json', 'clean-controls.json'] : args.set === 'breach' ? ['breach-cases.json'] : String(args.set ?? '').startsWith('rules') ? ['rule-cases.json'] : String(args.set ?? '').startsWith('llm') ? ['llm-cases.json'] : [args.set === 'negative' ? 'clean-controls.json' : 'vulngym-cases.json'];
    measurement = runProvenance(datasets.map(file => path.join(__dirname, file)));
    const picked = args.cases ? [...new Set(String(args.cases).split(','))].map(id => all.find(c => c.id === id)).filter(Boolean) : all;

    const errors = [];
    const completed = new Map();
    const checkpoint = () => {
        fs.mkdirSync(path.dirname(OUT), { recursive: true });
        fs.writeFileSync(`${OUT}.partial`, JSON.stringify({
            kind: 'incomplete-measurement', provenance: measurement,
            scoring: scoringAtStart, cases: [...completed.values()], errors,
            pending: picked.filter(c => !completed.has(c.id) && !errors.some(e => e.id === c.id)).map(c => c.id),
            tokens: tokensUsed(), interrupted: abort.signal.aborted,
        }, null, 2));
    };
    const cases = (
        await pool(picked, CONCURRENCY, async (c) => {
            try {
                const r = await runCase(c, route, pricing);
                completed.set(c.id, r);
                if (r.requestFailures?.rateLimited) errors.push({ id: c.id, error: `${r.requestFailures.rateLimited} model calls exhausted HTTP 429 retries; not a clean measurement.` });
                if (abort.signal.aborted && !errors.some(e => e.id === c.id)) errors.push({ id: c.id, error: 'Measurement interrupted; partial findings are not release evidence.' });
                checkpoint();
                console.log(`${c.id}: ${r.hits}/${r.total} found · ${r.findings.length} issues from ${r.rawFindings} findings (${r.precision.listed} listed, ${r.precision.unjudged} to judge) · $${r.spend.usd.toFixed(2)}`);
                return r;
            } catch (error) {
                console.error(`${c.id}: not measured — ${error.message}`);
                errors.push({ id: c.id, error: String(error.message).slice(0, 300) });
                checkpoint();
                return null;
            }
        })
    ).filter(Boolean);

    return report(cases, errors, picked.length, tokensUsed());
}

function report(cases, errors, pickedCount, tokens) {
    const byLanguage = {};
    for (const lang of [...new Set(cases.map((c) => c.language))]) {
        const of = cases.filter((c) => c.language === lang);
        const hits = of.reduce((s, c) => s + c.hits, 0);
        const total = of.reduce((s, c) => s + c.total, 0);
        byLanguage[lang] = { recall: total ? hits / total : null, hits, total, precision: precisionOf(of) };
    }
    const hits = cases.reduce((s, c) => s + c.hits, 0);
    const total = cases.reduce((s, c) => s + c.total, 0);
    const precision = precisionOf(cases);

    const byClass = {};
    const classOf = d => d.vulnerabilityClass ?? /\((\w+)\)/.exec(d.what)?.[1];
    const classes = new Set(cases.flatMap(c => [...(c.detail ?? []).map(classOf), ...c.findings.map(f => f.class)]).filter(Boolean));
    for (const cls of classes) {
        const detail = cases.flatMap(c => c.detail ?? []).filter(d => classOf(d) === cls);
        const findings = cases.flatMap(c => c.findings).filter(f => f.class === cls);
        const hits = detail.filter(d => d.ok).length;
        byClass[cls] = { hits, total: detail.length, recall: detail.length ? hits / detail.length : null,
            precision: precisionOf([{precision: {
                listed: findings.filter(f => f.matched).length,
                judgedReal: findings.filter(f => !f.matched && f.verdict === 'real').length,
                judgedFalse: findings.filter(f => !f.matched && f.verdict === 'false').length,
                unjudged: findings.filter(f => !f.matched && !f.verdict).length,
            }}]) };
    }

    const target = (TARGETS.models || {})[runSettings.model] || {};
    const result = {
        eval: 'security-scan',
        provenance: measurement,
        scoring: scoringAtStart,
        scoredAt: new Date().toISOString(),
        question: evalQuestion('evals/security-scan'),
        model: runSettings.model,
        runs: 1,
        metric: { name: 'recall', value: total ? hits / total : 0, floor: target.recall ?? null, baseline: null },
        precision,
        byLanguage,
        byClass,
        budgetUsd: runSettings.budgetUsd,
        sandbox: runSettings.sandbox,
        cases,
        tokens,
        infra: { errored: errors.length, total: pickedCount, errors },
    };

    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
    console.log(`\nrecall ${hits}/${total} · precision ${precision.value === null ? 'n/a' : (precision.value * 100).toFixed(0) + '%'} over ${precision.judged} judged (${precision.unjudged} unjudged) → ${OUT}`);
    for (const [lang, v] of Object.entries(byLanguage)) {
        console.log(`  ${lang}: recall ${v.hits}/${v.total}, precision ${v.precision.value === null ? 'n/a' : (v.precision.value * 100).toFixed(0) + '%'} (${v.precision.judged} judged, ${v.precision.unjudged} unjudged)`);
    }

    const problems = resultProblems(result);
    if (problems.length) console.error(`result problems: ${problems.join('; ')}`);
    if (cases.some(c => c.decoys)) {
        console.log(`\n${DECOYS.formatTable(DECOYS.familyTable(cases))}`);
        const verdict = DECOYS.gateDecision(cases, errors, TARGETS.decoys, DECOYS.pendingSecondReview(DECOYS.loadCases()));
        for (const r of verdict.reasons) console.error(r);
        if (args.gate) process.exit(verdict.exit);
        process.exit(errors.length ? 2 : 0);
    }
    if (errors.length > Math.floor(pickedCount * 0.05) || !cases.length) process.exit(2);
    if (args.gate && cases.every(c => c.expectedFindings !== undefined)) {
        if (cases.some(c => c.coverage.stoppedByBudget || c.coverage.done !== c.coverage.units)) {
            console.error('not measured: a negative control was not fully examined');
            process.exit(2);
        }
        process.exit(cases.some(c => c.findings.length > c.expectedFindings) ? 1 : 0);
    }
    if (args.gate) {
        if (!target.precision) {
            console.error(`not measured: no precision floor for ${runSettings.model} in targets.json`);
            process.exit(2);
        }
        const minJudged = target.minJudgedPerLanguage ?? 20;
        const short = Object.entries(byLanguage).filter(([, v]) => v.precision.judged < Math.min(minJudged, v.precision.judged + v.precision.unjudged));
        if (short.length) {
            console.error(`not measured: fewer than ${minJudged} judged findings in ${short.map(([l]) => l).join(', ')} (adjudications.json)`);
            process.exit(2);
        }
        const below = Object.entries(byLanguage).filter(([, v]) => v.precision.value === null || v.precision.value < target.precision);
        if (below.length) {
            console.error(`below the precision floor: ${below.map(([l, v]) => `${l} ${(v.precision.value * 100).toFixed(0)}%`).join(', ')}`);
            process.exit(1);
        }
    }
    process.exit(0);
}

main().catch((error) => {
    // The stack only: an error object can carry request headers.
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(2);
});
