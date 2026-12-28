import { execFile, execFileSync, spawn } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { killScript, SURVIVOR } from './detached-exec';

// The kill the engine sends after a timeout, run for real against real process trees: TERM, KILL for what ignored it, the
// children forked in between, no pgrep, and a command that already finished.

jest.setTimeout(40_000);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

describe('the kill of a detached command, in a real shell', () => {
    let root: string;
    const started: number[] = [];
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'kodus-kill-'));
        mkdirSync(join(root, 'state'));
    });
    afterEach(() => {
        for (const f of ['kid1', 'kid2', 'late']) if (existsSync(join(root, f))) started.push(Number(readFileSync(join(root, f), 'utf8')));
        for (const pid of started.splice(0)) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch {
                /* already gone */
            }
        }
        rmSync(root, { recursive: true, force: true });
    });

    /** Starts the runner as the engine's wrapper does (its own process, pid in the state directory). */
    const runner = async (body: string) => {
        const p = spawn('sh', ['-c', body], { cwd: root, detached: true, stdio: 'ignore' });
        p.unref();
        started.push(p.pid!);
        writeFileSync(join(root, 'state', 'pid'), String(p.pid));
        await sleep(600);
        return p.pid!;
    };
    const kill = (env: NodeJS.ProcessEnv = process.env, sh = 'sh', procDir?: string) =>
        new Promise<string>((resolve) => execFile(sh, ['-c', killScript(join(root, 'state'), procDir)], { env, cwd: root }, (_e, stdout) => resolve(stdout.trim())));
    const pidOf = (f: string) => Number(readFileSync(join(root, f), 'utf8'));
    /** Whether a child of this process is gone within 5 s: a killed one is a zombie until the event loop reaps it. */
    const gone = async (pid: number) => {
        for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
        return !alive(pid);
    };

    it('stops the process and everything it started, and says nothing', async () => {
        const pid = await runner('sleep 300 & echo $! > kid1; sleep 300 & echo $! > kid2; wait');
        expect(await kill()).toBe('');
        expect([pid, pidOf('kid1'), pidOf('kid2')].some(alive)).toBe(false);
    });

    it('kills with KILL what ignores TERM', async () => {
        const pid = await runner("trap '' TERM; sleep 300 & echo $! > kid1; while :; do sleep 1; done");
        expect(await kill()).toBe('');
        expect([pid, pidOf('kid1')].some(alive)).toBe(false);
    });

    it('also kills a child the runner forked after the first look at the tree', async () => {
        const pid = await runner("trap 'sleep 300 & echo $! > late' TERM; while :; do sleep 1; done");
        expect(await kill()).toBe('');
        expect([pid, pidOf('late')].some(alive)).toBe(false);
    });

    it('does nothing once the command finished: its pid may belong to someone else', async () => {
        const pid = await runner('sleep 300');
        writeFileSync(join(root, 'state', 'exit'), '0');
        expect(await kill()).toBe('');
        expect(alive(pid)).toBe(true);
    });

    it('reports a survivor when a start began and its pid never came', async () => {
        writeFileSync(join(root, 'state', 'started'), '');
        expect(await kill()).toBe(SURVIVOR);
    });

    // The start marker is taken with `set -C` (O_EXCL): of many takers at the same instant exactly one gets it, the rest see it taken.
    it('hands the start marker to exactly one of many takers at once', async () => {
        const outs = await Promise.all(Array.from({ length: 8 }, () => kill()));
        expect(outs.filter((o) => o === '')).toHaveLength(1);
        expect(outs.filter((o) => o === SURVIVOR)).toHaveLength(7);
    });

    // busybox and slim images have no pgrep: the tree is read from /proc; with neither, the main process is killed and a survivor is
    // reported, so the engine pulls no more on a claim it cannot vouch for.
    it('walks /proc when there is no pgrep, and reports a survivor when it cannot walk anything', async () => {
        const bin = join(root, 'bin');
        mkdirSync(bin);
        for (const tool of ['sleep', 'cat']) symlinkSync(execFileSync('sh', ['-c', `command -v ${tool}`]).toString().trim(), join(bin, tool));
        const pid = await runner('sleep 300 & echo $! > kid1; sleep 300 & echo $! > kid2; wait');
        const out = await kill({ PATH: bin }, execFileSync('sh', ['-c', 'command -v sh']).toString().trim());
        if (existsSync('/proc/self/stat')) {
            expect(out).toBe('');
            expect([pid, pidOf('kid1'), pidOf('kid2')].some(alive)).toBe(false);
        } else {
            expect(out).toBe(SURVIVOR);
            // This branch's script KILLs the root and exits at once (no TERM wait), and the root is this process's child: until
            // Node reaps it, kill(pid, 0) still finds the zombie. Wait for the reap, bounded; a root that was never killed stays.
            expect(await gone(pid)).toBe(true);
        }
    });

    // The /proc scan reads the parent as the field after the state, past the LAST ")" of the line: a command name may hold ") " itself.
    // A fake /proc built from the real tree (macOS has none) with such a name proves the parse, with no pgrep on the path.
    it('reads the tree from a /proc-style directory when there is no pgrep, names with ") " included', async () => {
        const bin = join(root, 'bin');
        mkdirSync(bin);
        for (const tool of ['sleep', 'cat']) symlinkSync(execFileSync('sh', ['-c', `command -v ${tool}`]).toString().trim(), join(bin, tool));
        const pid = await runner('sleep 300 & echo $! > kid1; sleep 300 & echo $! > kid2; wait');
        const fake = join(root, 'proc');
        const table = execFileSync('ps', ['-axo', 'pid=,ppid=']).toString().trim().split('\n').map((l) => l.trim().split(/\s+/));
        for (const [p, pp] of table) {
            mkdirSync(join(fake, p), { recursive: true });
            writeFileSync(join(fake, p, 'stat'), `${p} (we) ird) S ${pp} 1 1 0 -1\n`);
        }
        const out = await kill({ PATH: bin }, execFileSync('sh', ['-c', 'command -v sh']).toString().trim(), fake);
        expect(out).toBe('');
        expect([pid, pidOf('kid1'), pidOf('kid2')].some(alive)).toBe(false);
    });
});
