import { spawnSync } from 'child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The baseline tool and its ratchet (scripts/runtime/silent-catch-baseline.mjs), run as CI runs it,
// on a temporary tree so no real file changes.

const ROOT = join(__dirname, '../../../../..');
const TOOL = join(ROOT, 'scripts/runtime/silent-catch-baseline.mjs');
const FILE = 'apps/runtime/src/worker/fixture.ts';

let dir: string;
const run = (...args: string[]) => spawnSync('node', [TOOL, '--root', dir, '--baseline', join(dir, 'baseline.json'), '--watch', join(dir, 'watch.json'), ...args], { encoding: 'utf8' });
const put = (code: string) => writeFileSync(join(dir, FILE), code);
const read = (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf8'));

const TWO = 'export async function g() { await a().catch(() => undefined); }\nexport async function h() { await b().catch(() => undefined); }\n';

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'silent-catch-'));
    mkdirSync(join(dir, 'apps/runtime/src/worker'), { recursive: true });
    put(TWO);
    expect(run('--init').status).toBe(0);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('silent-catch baseline tool', () => {
    it('--init records every site with a reason, and --check passes', () => {
        const b = read('baseline.json');
        expect(b.entries).toHaveLength(2);
        for (const e of b.entries) {
            expect(e.status).toBe('baseline');
            expect(e.reason.length).toBeGreaterThan(0);
        }
        expect(run('--check').status).toBe(0);
    });

    it('--check fails on a stale entry', () => {
        put('export async function g() { await a().catch(() => undefined); }\n');
        const r = run('--check');
        expect(r.status).toBe(1);
        expect(r.stdout).toMatch(/stale entry/);
    });

    it('--check fails on an unlisted site and on an entry without a reason', () => {
        put(`${TWO}export async function k() { await c().catch(() => undefined); }\n`);
        expect(run('--check').stdout).toMatch(/site not in the baseline/);
        const b = read('baseline.json');
        b.entries[0].reason = '';
        put(TWO);
        writeFileSync(join(dir, 'baseline.json'), JSON.stringify(b));
        expect(run('--check').stdout).toMatch(/without a reason/);
    });

    it('--check fails on a justified entry that does not name its creation site', () => {
        const b = read('baseline.json');
        b.entries[0].status = 'justified';
        b.entries[0].reason = 'it is fine';
        writeFileSync(join(dir, 'baseline.json'), JSON.stringify(b));
        expect(run('--check').stdout).toMatch(/creation site/);
    });

    it('--write drops an entry whose site was fixed', () => {
        put('export async function g() { await a().catch(() => undefined); }\nexport async function h() { await b(); }\n');
        expect(run('--write').status).toBe(0);
        expect(read('baseline.json').entries).toHaveLength(1);
        expect(run('--check').status).toBe(0);
    });

    it('--write re-keys a renamed site but cannot ADD an entry', () => {
        put(TWO.replace('function g', 'function g2'));
        expect(run('--write').status).toBe(0);
        expect(run('--check').status).toBe(0);
        put(`${TWO.replace('function g', 'function g2')}export async function k() { await c().catch(() => undefined); }\n`);
        const before = readFileSync(join(dir, 'baseline.json'), 'utf8');
        const r = run('--write');
        expect(r.status).toBe(1);
        expect(r.stdout).toMatch(/cannot add an entry/);
        expect(readFileSync(join(dir, 'baseline.json'), 'utf8')).toBe(before);
    });

    it('--init refuses to overwrite an existing baseline', () => {
        expect(run('--init').status).toBe(1);
    });

    it('--ratchet fails against a base with fewer entries or without a given entry, and passes when equal or smaller', () => {
        const base = join(dir, 'base.json');
        copyFileSync(join(dir, 'baseline.json'), base);
        expect(run('--ratchet', '--base-file', base).status).toBe(0);
        // an entry hand-added since the base
        const b = read('baseline.json');
        b.entries.push({ fingerprint: `${FILE} | k | R2 | c() | #0`, status: 'baseline', reason: 'hand written' });
        writeFileSync(join(dir, 'baseline.json'), JSON.stringify(b));
        const r = run('--ratchet', '--base-file', base);
        expect(r.status).toBe(1);
        expect(r.stdout).toMatch(/baseline grew/);
        expect(r.stdout).toMatch(/entry added since the base/);
        // removing entries is fine
        put('export async function g() { await a().catch(() => undefined); }\n');
        run('--write');
        expect(run('--ratchet', '--base-file', base).status).toBe(0);
    });

    it('--ratchet FAILS when the base ref cannot be resolved (a failed fetch must not disable the gate)', () => {
        const r = run('--ratchet', '--base-ref', 'definitely-not-a-ref');
        expect(r.status).toBe(1);
        expect(r.stdout).toMatch(/cannot be resolved/);
    });

    it('--ratchet passes as a first landing only when the ref resolves and holds no baseline file', () => {
        const git = (...a: string[]) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
        git('init', '-q');
        git('commit', '-q', '--allow-empty', '-m', 'base');
        const r = run('--ratchet', '--base-ref', 'HEAD');
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/first landing/);
    });

    it('--check-watch fails when return-only or continue-only catches grow above the committed number', () => {
        expect(run('--check-watch').status).toBe(0);
        put(`${TWO}export async function r() { try { await a(); } catch { return null; } }\n`);
        const r = run('--check-watch');
        expect(r.status).toBe(1);
        expect(r.stdout).toMatch(/return-only catches 1 > committed 0/);
        put(`${TWO}export async function r() { for (;;) { try { await a(); } catch { continue; } } }\n`);
        expect(run('--check-watch').stdout).toMatch(/continue-only catches 1 > committed 0/);
    });

    it('--write lowers the watch count but never raises it, and --ratchet fails a raised count', () => {
        put(`${TWO}export async function r() { try { await a(); } catch { return null; } }\n`);
        run('--write');
        expect(read('watch.json')).toEqual({ returnOnly: 0, continueOnly: 0 });
        const base = join(dir, 'base.json');
        const baseWatch = join(dir, 'base-watch.json');
        copyFileSync(join(dir, 'baseline.json'), base);
        writeFileSync(baseWatch, JSON.stringify({ returnOnly: 0, continueOnly: 0 }));
        writeFileSync(join(dir, 'watch.json'), JSON.stringify({ returnOnly: 3, continueOnly: 0 }));
        const r = run('--ratchet', '--base-file', base, '--base-watch-file', baseWatch);
        expect(r.status).toBe(1);
        expect(r.stdout).toMatch(/return-only catches grew/);
    });
});

describe('the committed baseline', () => {
    it('is exact for the real tree, within the ratchet of itself, and within the watch bound', () => {
        const r = spawnSync('node', [TOOL, '--check', '--check-watch'], { encoding: 'utf8', cwd: ROOT });
        expect(r.stdout).toMatch(/baseline exact/);
        expect(r.status).toBe(0);
    });
});
