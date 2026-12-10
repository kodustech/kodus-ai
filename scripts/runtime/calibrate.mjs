#!/usr/bin/env node
// Calibration of the Kody Runtime: PRs with known, planted outcomes, run through the product, and the verdict
// compared with what each one must say. A missed bug and a false regression both fail it. Run it after a change to
// the planner, the gate or the publisher, on the dev stack that runs the change (docs/runtime/calibration.md).
//
//   node scripts/runtime/calibrate.mjs --repo <owner/name> scripts/runtime/calibration/shop-cases.json
//   node scripts/runtime/calibrate.mjs --repo <owner/name> --no-trigger <cases.json>   # judge the comments already there
//
// It comments `@kody proof` on each PR (the product's own trigger), waits for the Runtime comment of a Run requested
// after that, and reads its findings. It needs `gh` signed in with access to the repository.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const MARKER = '<!-- kody-runtime:comment';
const POLL_MS = 30_000;
const TIMEOUT_MS = 60 * 60_000;

/**
 * The routes the comment reports as failing: every "❌ Regression" or "❌ Error on a new endpoint"
 * bullet of the Findings section, by the first code span of the bullet or of its next line.
 */
export function failingRoutes(body) {
    const lines = body.split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        if (!/^- ❌ \*\*(Regression|Error on a new endpoint)/.test(lines[i])) continue;
        const own = lines[i].replace(/^- ❌ \*\*[^*]*\*\*/, '');
        const span = /`([^`]+)`/.exec(own) ?? /^ {2}`([^`]+)`/.exec(lines[i + 1] ?? '');
        if (span) out.push(span[1]);
    }
    return [...new Set(out)];
}

/** The comment is the final report: no longer queued or running. */
export const isFinal = (body) => !/^### .*(running|queued)/m.test(body.split('\n')[0] ?? '');

/** What one case's comment says against what it must say. */
export function judge(expect, body) {
    const failing = failingRoutes(body);
    const missed = (expect.regressions ?? []).filter((r) => !failing.includes(r));
    const falsePositives = failing.filter((r) => !(expect.regressions ?? []).includes(r));
    return { failing, missed, falsePositives, pass: missed.length === 0 && falsePositives.length === 0 };
}

const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function runtimeComment(repo, pr) {
    const all = JSON.parse(gh(['api', `repos/${repo}/issues/${pr}/comments`, '--paginate', '--slurp']));
    const mine = all.flat().filter((c) => typeof c.body === 'string' && c.body.includes(MARKER));
    return mine.at(-1);
}

async function waitFinal(repo, pr, after) {
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
        const c = runtimeComment(repo, pr);
        if (c && new Date(c.updated_at) > after && isFinal(c.body)) return c.body;
        if (Date.now() > deadline) throw new Error(`#${pr}: no final Runtime comment within ${TIMEOUT_MS / 60_000} min`);
        await new Promise((r) => setTimeout(r, POLL_MS));
    }
}

async function main(argv) {
    const repoAt = argv.indexOf('--repo');
    const repo = repoAt >= 0 ? argv[repoAt + 1] : undefined;
    const trigger = !argv.includes('--no-trigger');
    const file = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--repo').at(-1);
    if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !file) {
        console.error('usage: calibrate.mjs --repo <owner/name> [--no-trigger] <cases.json>');
        process.exit(2);
    }
    const cases = JSON.parse(readFileSync(file, 'utf8')).cases;
    const started = new Date(Date.now() - 1_000);
    if (trigger) for (const c of cases) gh(['pr', 'comment', String(c.pr), '-R', repo, '--body', '@kody proof']);
    const results = [];
    for (const c of cases) {
        const body = trigger ? await waitFinal(repo, c.pr, started) : (runtimeComment(repo, c.pr)?.body ?? '');
        results.push({ c, r: judge(c.expect, body), heading: body.split('\n')[0] });
    }
    for (const { c, r, heading } of results) {
        console.log(`${r.pass ? 'PASS' : 'FAIL'} #${c.pr} ${c.name}: ${heading}`);
        for (const m of r.missed) console.log(`  missed regression: ${m}`);
        for (const f of r.falsePositives) console.log(`  false regression:  ${f}`);
    }
    const failed = results.filter((x) => !x.r.pass).length;
    console.log(`\n${results.length - failed}/${results.length} cases hold`);
    process.exit(failed ? 1 : 0);
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
