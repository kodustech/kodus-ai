#!/usr/bin/env node
// The baseline and the ratchet of kodusRuntime/no-silent-catch
// (scripts/runtime/eslint-no-silent-catch.js, docs/runtime/degrade.md).
//
//   --init          create the baseline from the current tree (only when none exists)
//   --write         drop entries whose site is gone and re-key entries whose site was
//                   renamed. It REFUSES to add an entry: a new site is fixed (degrade,
//                   settled, rethrow) or hand-written with a reason.
//   --check         fail when an entry is stale, a site is unlisted, an entry has no
//                   reason, or a justified entry does not name its creation site
//   --check-watch   fail when the return-only / continue-only catch count (the watch
//                   list: partially covered, not banned) is above the committed one
//   --ratchet       fail when the baseline or the watch count grew against the base
//                   ref (default origin/main) or --base-file / --base-watch-file
//   --root <dir> --baseline <file> --watch <file>   override the defaults (specs)
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const { findSites, inScope } = require('./silent-catch-sites.js');
const { parse } = require('@typescript-eslint/parser');

const ROOTS = ['apps/runtime', 'libs/runtime', 'libs/runtime-publish'];

function listFiles(root, rel, out = []) {
    const dir = path.join(root, rel);
    if (!existsSync(dir)) return out;
    for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist') continue;
        const r = `${rel}/${name}`;
        const st = statSync(path.join(root, r));
        if (st.isDirectory()) listFiles(root, r, out);
        else if (r.endsWith('.ts') && inScope(r)) out.push(r);
    }
    return out;
}

/** All sites of the tree under `root`. */
export function scanTree(root) {
    const sites = [];
    for (const rel of ROOTS.flatMap((r) => listFiles(root, r)).sort()) {
        const text = readFileSync(path.join(root, rel), 'utf8');
        const ast = parse(text, { range: true, loc: true, sourceType: 'module', comment: false });
        for (const s of findSites(ast, text, rel)) sites.push({ kind: s.kind, fingerprint: s.fingerprint, line: s.line, file: rel });
    }
    return sites;
}

const fileOf = (fp) => fp.split(' | ')[0];
const kindOf = (fp) => fp.split(' | ')[2];
const justifiedNeedsCreationSite = (e) => e.status !== 'justified' || /creation site|created (at|in|by)|created with/i.test(e.reason || '');

export function readJson(file) {
    return JSON.parse(readFileSync(file, 'utf8'));
}

export function counts(sites) {
    return {
        returnOnly: sites.filter((s) => s.kind === 'watch-return').length,
        continueOnly: sites.filter((s) => s.kind === 'watch-continue').length,
    };
}

/** What --check reports: [] when the baseline is exact. */
export function checkBaseline(baseline, sites) {
    const problems = [];
    const live = new Set(sites.filter((s) => s.kind === 'R1' || s.kind === 'R2').map((s) => s.fingerprint));
    const listed = new Set(baseline.entries.map((e) => e.fingerprint));
    for (const e of baseline.entries) {
        if (!live.has(e.fingerprint)) problems.push(`stale entry (no such site): ${e.fingerprint}`);
        if (!e.reason || !String(e.reason).trim()) problems.push(`entry without a reason: ${e.fingerprint}`);
        if (e.status !== 'baseline' && e.status !== 'justified') problems.push(`entry status must be baseline|justified: ${e.fingerprint}`);
        if (!justifiedNeedsCreationSite(e)) problems.push(`justified entry must name the creation site in its reason: ${e.fingerprint}`);
    }
    for (const fp of live) if (!listed.has(fp)) problems.push(`site not in the baseline: ${fp}`);
    return problems;
}

/**
 * The baseline after --write: entries whose site is gone are dropped, a renamed
 * site's entry is re-keyed (same file and kind). Returns {entries} or {refused}.
 */
export function rewriteBaseline(baseline, sites) {
    const live = sites.filter((s) => s.kind === 'R1' || s.kind === 'R2').map((s) => s.fingerprint);
    const liveSet = new Set(live);
    const kept = baseline.entries.filter((e) => liveSet.has(e.fingerprint));
    const keptSet = new Set(kept.map((e) => e.fingerprint));
    const orphans = baseline.entries.filter((e) => !liveSet.has(e.fingerprint));
    const fresh = live.filter((fp) => !keptSet.has(fp));
    const added = [];
    const rekeyed = [];
    for (const fp of fresh) {
        const i = orphans.findIndex((o) => fileOf(o.fingerprint) === fileOf(fp) && kindOf(o.fingerprint) === kindOf(fp));
        if (i < 0) added.push(fp);
        else rekeyed.push({ ...orphans.splice(i, 1)[0], fingerprint: fp });
    }
    if (added.length) return { refused: added };
    const order = new Map(live.map((fp, i) => [fp, i]));
    const entries = [...kept, ...rekeyed].sort((a, b) => order.get(a.fingerprint) - order.get(b.fingerprint));
    return { entries };
}

/** What --ratchet reports against the base baseline and watch counts. */
export function ratchet(baseline, base, watch, baseWatch) {
    const problems = [];
    const baseSet = new Set(base.entries.map((e) => e.fingerprint));
    if (baseline.entries.length > base.entries.length) problems.push(`baseline grew: ${base.entries.length} -> ${baseline.entries.length}`);
    for (const e of baseline.entries) if (!baseSet.has(e.fingerprint)) problems.push(`entry added since the base: ${e.fingerprint}`);
    if (baseWatch) {
        if (watch.returnOnly > baseWatch.returnOnly) problems.push(`return-only catches grew: ${baseWatch.returnOnly} -> ${watch.returnOnly}`);
        if (watch.continueOnly > baseWatch.continueOnly) problems.push(`continue-only catches grew: ${baseWatch.continueOnly} -> ${watch.continueOnly}`);
    }
    return problems;
}

function arg(argv, name) {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
}

/**
 * Reads a JSON file at a git ref. A ref that cannot be resolved is an error (a failed fetch must
 * not turn the ratchet into a pass); a file absent from a resolvable ref is `absent` (first landing).
 */
function fromGit(root, ref, rel) {
    const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    } catch {
        return { error: `base ref ${ref} cannot be resolved (fetch it, or pass --base-file)` };
    }
    try {
        git(['cat-file', '-e', `${ref}:${rel}`]);
    } catch {
        return { absent: true };
    }
    try {
        return { json: JSON.parse(git(['show', `${ref}:${rel}`])) };
    } catch (e) {
        return { error: `base ${rel} at ${ref} is unreadable: ${e.message}` };
    }
}

export function main(argv, log = console.log) {
    const root = path.resolve(arg(argv, '--root') ?? path.join(here, '..', '..'));
    const baselineFile = arg(argv, '--baseline') ?? path.join(root, 'scripts/runtime/silent-catch-baseline.json');
    const watchFile = arg(argv, '--watch') ?? path.join(root, 'scripts/runtime/silent-catch-watch.json');
    const sites = scanTree(root);
    const now = counts(sites);
    const fail = (problems) => {
        for (const p of problems) log(`FAIL ${p}`);
        return 1;
    };
    const baselineJson = (entries) => `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;

    if (argv.includes('--init')) {
        if (existsSync(baselineFile)) return fail(['--init refuses to overwrite an existing baseline']);
        const entries = sites.filter((s) => s.kind === 'R1' || s.kind === 'R2').map((s) => ({ fingerprint: s.fingerprint, status: 'baseline', reason: 'Existing site, not yet converted to degrade/settled (Wave 1 converts the critical path).' }));
        writeFileSync(baselineFile, baselineJson(entries));
        writeFileSync(watchFile, `${JSON.stringify(now, null, 2)}\n`);
        log(`baseline written: ${entries.length} entries; watch ${JSON.stringify(now)}`);
        return 0;
    }
    const baseline = readJson(baselineFile);
    if (argv.includes('--write')) {
        const r = rewriteBaseline(baseline, sites);
        if (r.refused) return fail([...r.refused.map((fp) => `--write cannot add an entry: ${fp}`), 'fix the site, or add the entry by hand with a reason']);
        writeFileSync(baselineFile, baselineJson(r.entries));
        const w = existsSync(watchFile) ? readJson(watchFile) : now;
        const lowered = { returnOnly: Math.min(w.returnOnly, now.returnOnly), continueOnly: Math.min(w.continueOnly, now.continueOnly) };
        writeFileSync(watchFile, `${JSON.stringify(lowered, null, 2)}\n`);
        log(`baseline rewritten: ${r.entries.length} entries; watch ${JSON.stringify(lowered)}`);
        return 0;
    }
    let code = 0;
    if (argv.includes('--check')) {
        const problems = checkBaseline(baseline, sites);
        if (problems.length) code = fail(problems);
        else log(`baseline exact: ${baseline.entries.length} entries`);
    }
    if (argv.includes('--check-watch')) {
        const w = readJson(watchFile);
        const problems = [];
        if (now.returnOnly > w.returnOnly) problems.push(`return-only catches ${now.returnOnly} > committed ${w.returnOnly} (partially covered; convert or justify)`);
        if (now.continueOnly > w.continueOnly) problems.push(`continue-only catches ${now.continueOnly} > committed ${w.continueOnly}`);
        if (problems.length) code = fail(problems);
        else log(`watch list within bounds: ${JSON.stringify(now)} <= ${JSON.stringify(w)}`);
    }
    if (argv.includes('--ratchet')) {
        const baseFile = arg(argv, '--base-file');
        const baseWatchFile = arg(argv, '--base-watch-file');
        const ref = arg(argv, '--base-ref') ?? 'origin/main';
        const gitBase = baseFile ? undefined : fromGit(root, ref, 'scripts/runtime/silent-catch-baseline.json');
        if (gitBase?.error) return fail([`ratchet: ${gitBase.error}`]);
        const base = baseFile ? readJson(baseFile) : gitBase.json;
        let baseWatch;
        if (baseWatchFile) baseWatch = readJson(baseWatchFile);
        else if (!baseFile && base) {
            const w = fromGit(root, ref, 'scripts/runtime/silent-catch-watch.json');
            if (w.error) return fail([`ratchet: ${w.error}`]);
            baseWatch = w.json;
        }
        if (!base) log(`ratchet: ${ref} resolves but has no baseline file; first landing, nothing to compare`);
        else {
            const problems = ratchet(baseline, base, existsSync(watchFile) ? readJson(watchFile) : now, baseWatch);
            if (problems.length) code = fail(problems);
            else log(`ratchet ok against ${baseFile ?? ref}: ${baseline.entries.length} <= ${base.entries.length}`);
        }
    }
    return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
