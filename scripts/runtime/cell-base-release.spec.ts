import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// The cell base release (.github/workflows/runtime-cell-base-release.yml): which cell the pools run against a release's,
// and the cell base build's handling of a template agent37 already holds.

const ROOT = resolve(__dirname, '../..');
const POOLS = join(ROOT, 'scripts/runtime/cell-base-pools.sh');
const BUILD = join(ROOT, 'scripts/runtime/dev-agent37/build-cell-base.sh');
const WORKFLOW = join(ROOT, '.github/workflows/runtime-cell-base-release.yml');

/** The CELL_PATHS the workflow sets: the test compares exactly what the release compares. */
function cellPaths(): string {
    const m = /^\s+CELL_PATHS:\s*(.+)$/m.exec(readFileSync(WORKFLOW, 'utf8'));
    if (!m) throw new Error('no CELL_PATHS in the release workflow');
    return m[1].trim();
}

const dirs: string[] = [];
const tmp = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('cell-base-pools.sh: a release against the cell the pools run', () => {
    let repo: string;
    const git = (...args: string[]) => {
        const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
        return r.stdout.trim();
    };
    const write = (path: string, text: string) => {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), text);
    };
    const commit = (path: string, text: string, tag?: string) => {
        write(path, text);
        git('add', '-A');
        git('commit', '-qm', `change ${path}`);
        if (tag) git('tag', tag);
        return git('rev-parse', 'HEAD');
    };
    const tfvars = (template: string) => {
        const p = join(tmp('tfvars-'), 'runtime-control-plane.tfvars');
        writeFileSync(p, `cell_base_image    = "x@sha256:${'0'.repeat(64)}"\ncell_base_template = "${template}"\n`);
        return p;
    };
    const run = (file: string, sha: string) => spawnSync('bash', [POOLS, file, sha], { cwd: repo, encoding: 'utf8', env: { ...process.env, CELL_PATHS: cellPaths() } });
    const out = (r: ReturnType<typeof run>) => Object.fromEntries(r.stdout.trim().split('\n').map((l) => l.split('=', 2) as [string, string]));
    const nameOf = (sha: string) => `kodus-cell-a37-${sha.slice(0, 12)}-i123456789`;

    let first: string;
    let releaseN: string;
    let releaseN1: string;

    beforeAll(() => {
        repo = tmp('cell-base-pools-');
        git('init', '-q');
        write('scripts/runtime/dev-agent37/build-cell-base.sh', 'build\n');
        write('scripts/runtime/dev-agent37/entrypoint.sh', 'entry\n');
        write('scripts/runtime/dev-agent37/base-setup.sh', 'setup\n');
        write('scripts/runtime/dev-agent37/network-check.sh', 'net\n');
        write('docker/runtime-cell-base/Dockerfile', 'FROM x\n');
        first = commit('apps/runtime-cell/cmd/cell/main.go', 'package main // 1\n', '1.0.0');
        // Release N changes the cell; its image is not applied yet, so the release workflow stopped and the pools stay on `first`.
        releaseN = commit('apps/runtime-cell/cmd/cell/main.go', 'package main // 2\n', '1.1.0');
        // Release N+1 changes no cell path since N.
        releaseN1 = commit('README.md', 'docs\n', '1.2.0');
    });

    it('carries a cell change of an earlier release the pools never took (the previous-tag diff saw none)', () => {
        // What the workflow compared before: N+1 against N, on the cell paths, finds nothing.
        expect(spawnSync('git', ['diff', '--quiet', '1.1.0', releaseN1, '--', ...cellPaths().split(/\s+/)], { cwd: repo }).status).toBe(0);
        const r = run(tfvars(nameOf(first)), releaseN1);
        expect(r.status).toBe(0);
        expect(out(r)).toEqual({ changed: 'true', running: first, template: nameOf(first) });
    });

    it('builds nothing when the pools already run the release cell, under an older commit with the same cell', () => {
        const r = run(tfvars(nameOf(releaseN)), releaseN1);
        expect(r.status).toBe(0);
        expect(out(r).changed).toBe('false');
    });

    it('reads a name without the installer part (the default before the installer was named)', () => {
        const r = run(tfvars(`kodus-cell-a37-${first.slice(0, 12)}`), releaseN1);
        expect(r.status).toBe(0);
        expect(out(r).changed).toBe('true');
    });

    it('counts only what build-cell-base.sh packs', () => {
        const before = git('rev-parse', 'HEAD');
        const notPacked = [commit('scripts/runtime/dev-agent37/network-check.sh', 'net 2\n'), commit('docker/runtime-cell-base/Dockerfile', 'FROM y\n')];
        for (const sha of notPacked) expect(out(run(tfvars(nameOf(before)), sha)).changed).toBe('false');
        for (const path of ['scripts/runtime/dev-agent37/entrypoint.sh', 'scripts/runtime/dev-agent37/base-setup.sh', 'scripts/runtime/dev-agent37/build-cell-base.sh', 'apps/runtime-cell/builder-image/Dockerfile']) {
            const base = git('rev-parse', 'HEAD');
            const sha = commit(path, `changed ${path}\n`);
            expect([path, out(run(tfvars(nameOf(base)), sha)).changed]).toEqual([path, 'true']);
        }
    });

    it.each(['kodus-cell-2-2-24', 'kodus-cell-pilot-1'])('builds the canonical template when the pools run the hand-named %s (no cell commit in the name)', (template) => {
        // The first release after the pools moved to Terraform: whatever cell that template holds, the release builds
        // kodus-cell-a37-<commit>-i<installer> for its own cell and moves the pools to it. Never "unchanged", never a stop.
        const r = run(tfvars(template), releaseN1);
        expect(r.status).toBe(0);
        expect(out(r)).toEqual({ changed: 'true', running: '', template });
    });

    it.each([
        ['a commit this repository does not hold', 'kodus-cell-a37-abcdefabcdef-i123456789', /is not one commit of this repository/],
        ['a canonical name that does not parse', 'kodus-cell-a37-abc', /does not parse/],
        ['a name outside kodus-cell-<name>', 'Other_Template', /not a cell base name/],
        ['an empty name', '', /names no template/],
    ])('fails, never "unchanged", on %s', (_what, template, error) => {
        const r = run(tfvars(template), releaseN1);
        expect(r.status).toBe(1);
        expect(r.stdout).toBe('');
        expect(r.stderr).toMatch(error);
    });

    it('fails when the tfvars cannot be read, has no single cell_base_template line or no quoted value', () => {
        expect(run(join(tmp('none-'), 'missing.tfvars'), releaseN1).status).toBe(1);
        const two = join(tmp('two-'), 'two.tfvars');
        writeFileSync(two, `cell_base_template = "${nameOf(first)}"\ncell_base_template = "${nameOf(releaseN)}"\n`);
        const r = run(two, releaseN1);
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(/2 cell_base_template lines/);
        const none = join(tmp('zero-'), 'zero.tfvars');
        writeFileSync(none, `cell_base_image = "x@sha256:${'0'.repeat(64)}"\n`);
        expect(run(none, releaseN1)).toMatchObject({ status: 1, stdout: '', stderr: expect.stringMatching(/0 cell_base_template lines/) });
        const unquoted = join(tmp('unquoted-'), 'unquoted.tfvars');
        writeFileSync(unquoted, `cell_base_template = var.base\n`);
        expect(run(unquoted, releaseN1)).toMatchObject({ status: 1, stdout: '', stderr: expect.stringMatching(/names no template/) });
    });
});

describe('build-cell-base.sh: a template agent37 already holds', () => {
    const VERSION = 'a37-0123456789ab';
    const INSTALLER = '123456789';

    /** Runs the Cloud build task's command line against a stubbed agent37 (curl on PATH) that holds the template `held`. */
    function build(held: { status?: string; description: string }) {
        const dir = tmp('cell-base-build-');
        const pkg = join(dir, 'pkg');
        mkdirSync(pkg);
        writeFileSync(join(pkg, 'pkg.tgz'), 'package');
        const sum = createHash('sha256').update('package').digest('hex');
        writeFileSync(join(pkg, 'pkg.env'), `VERSION=${VERSION}\nSHA=012345678\nINSTALLER_SHA=${INSTALLER}\nSUM=${sum}\n`);
        writeFileSync(join(dir, 'key'), 'not-a-key');
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        const calls = join(dir, 'calls');
        writeFileSync(join(dir, 'template.json'), JSON.stringify(held));
        // The existence check asks only for the status code; a read of the template answers it; anything else (a VM) answers nothing.
        writeFileSync(
            join(bin, 'curl'),
            `#!/bin/bash\nprintf '%s\\n' "$*" >> "${calls}"\nfor a in "$@"; do [ "$a" = -w ] && { printf 200; exit 0; }; done\nfor a in "$@"; do [ "$a" = POST ] && { printf '{"id": ""}'; exit 0; }; done\ncat "${join(dir, 'template.json')}"\n`,
        );
        chmodSync(join(bin, 'curl'), 0o755);
        const r = spawnSync('bash', [BUILD, '--from-package', pkg, '--name', 'kodus-cell-test', '--new-only', '--expect-version', VERSION], {
            encoding: 'utf8',
            env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, AGENT37_KEY_FILE: join(dir, 'key') },
        });
        return { ...r, calls: readFileSync(calls, 'utf8') };
    }
    const description = `kodus cell base ${VERSION}, installer ${INSTALLER}`;

    it.each(['failed', 'creating', undefined])('refuses a held template that is %s, and boots nothing from it', (status) => {
        const r = build({ ...(status ? { status } : {}), description });
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(/not ready: delete it or build under a new name/);
        expect(r.calls).not.toMatch(/POST/);
    });

    it('boots a ready template of this package to check it', () => {
        const r = build({ status: 'ready', description });
        // The stub makes no VM: the script stops at the instance id, after asking for the check VM.
        expect(r.stderr).toMatch(/agent37 returned no instance id for a VM from kodus-cell-test/);
        expect(r.calls).toMatch(/-X POST https:\/\/api\.agent37\.com\/v1\/instances/);
    });

    it('still refuses a ready template of another base', () => {
        const r = build({ status: 'ready', description: `kodus cell base a37-ffffffffffff, installer ${INSTALLER}` });
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(/of another base/);
        expect(r.calls).not.toMatch(/POST/);
    });
});
