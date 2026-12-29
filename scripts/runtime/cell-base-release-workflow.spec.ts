import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';

// The cell base release workflow end to end on a release whose cell has no applied image yet: it must build that image
// and end red until its PR is applied, never stop green with nothing built.

const ROOT = resolve(__dirname, '../..');
const RELEASE = join(ROOT, '.github/workflows/runtime-cell-base-release.yml');
const IMAGE = join(ROOT, '.github/workflows/runtime-cell-base-image.yml');

type Step = { name?: string; id?: string; run?: string; if?: string };
type Job = { if?: string; needs?: string | string[]; uses?: string; with?: Record<string, string>; secrets?: Record<string, string>; steps?: Step[]; outputs?: Record<string, string> };
type Workflow = { on: Record<string, any>; env?: Record<string, string>; jobs: Record<string, Job> };

const release = (): Workflow => parse(readFileSync(RELEASE, 'utf8'));
const image = (): Workflow => parse(readFileSync(IMAGE, 'utf8'));

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
};

/** Runs the gate's "Compare the applied image" script against a repository whose applied image packs `applied`. */
function runCheck(opts: {
    event: string;
    target: 'same' | 'changed' | 'older' | 'diverged' | 'main-with-hotfix' | 'main-without-hotfix';
    inputCommit?: boolean;
    /** a release tag on the applied image's commit */
    appliedTag?: string;
    refName?: string;
}) {
    const dir = mkdtempSync(join(tmpdir(), 'cell-release-wf-'));
    dirs.push(dir);
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'apps/runtime-cell'), { recursive: true });
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.test');
    git(repo, 'config', 'user.name', 'test');
    // One cell file, two lines: main changes line a, the hotfix line changes line b.
    const gap = Array.from({ length: 6 }, (_, i) => `// ${i}`).join('\n');
    const cell = (a: string, b: string) =>
        writeFileSync(join(repo, 'apps/runtime-cell/main.go'), `package main\n// a: ${a}\n${gap}\n// b: ${b}\n`);
    cell('v1', 'v1');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'one');
    const first = git(repo, 'rev-parse', 'HEAD');
    cell('v2', 'v1');
    git(repo, 'commit', '-qam', 'two');
    const second = git(repo, 'rev-parse', 'HEAD');
    // A hotfix line off the first commit, with a cell change of its own.
    git(repo, 'checkout', '-qb', 'hotfix', first);
    cell('v1', 'hotfix');
    git(repo, 'commit', '-qam', 'hotfix');
    const side = git(repo, 'rev-parse', 'HEAD');
    // main after the hotfix was squashed into it: both changes, and the hotfix commit is not an ancestor.
    git(repo, 'checkout', '-qb', 'main-after', second);
    cell('v2', 'hotfix');
    git(repo, 'commit', '-qam', 'hotfix squashed');
    const squashed = git(repo, 'rev-parse', 'HEAD');

    // applied image revision and the commit this run releases
    const pairs: Record<typeof opts.target, [string, string]> = {
        same: [second, second],
        changed: [first, second],
        older: [second, first],
        diverged: [second, side],
        'main-with-hotfix': [side, squashed],
        'main-without-hotfix': [side, second],
    };
    const [applied, target] = pairs[opts.target];

    if (opts.appliedTag) git(repo, 'tag', opts.appliedTag, applied);

    mkdirSync(join(repo, 'infra/envs/aws/prod'), { recursive: true });
    writeFileSync(
        join(repo, 'infra/envs/aws/prod/runtime-control-plane.tfvars'),
        `cell_base_image = "registry.example.test/cell-base-prod@sha256:${'a'.repeat(64)}"\ncell_base_template = "kodus-cell-a37-${first.slice(0, 12)}-iabcdef123"\n`,
    );
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const labels = JSON.stringify({
        config: {
            Labels: {
                'io.kodus.runtime.cell.version': `a37-${applied.slice(0, 12)}`,
                'org.opencontainers.image.revision': applied,
                'io.kodus.runtime.installer.revision': 'abcdef123',
            },
        },
    });
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho '${labels}'\n`);
    chmodSync(join(bin, 'docker'), 0o755);

    const gate = release().jobs.gate;
    const script = gate.steps!.find((s) => s.id === 'check')!.run!;
    const out = join(dir, 'out');
    const summary = join(dir, 'summary');
    writeFileSync(out, '');
    writeFileSync(summary, '');
    const r = spawnSync('bash', ['-c', script], {
        cwd: repo,
        encoding: 'utf8',
        env: {
            PATH: `${bin}:${process.env.PATH}`,
            STACK_ENV: 'prod',
            INPUT_NAME: '',
            CELL_PATHS: 'apps/runtime-cell',
            GITHUB_EVENT_NAME: opts.event,
            GITHUB_REF_NAME: opts.refName ?? '9.9.9',
            GITHUB_SHA: opts.inputCommit ? second : target,
            TARGET_SHA: target,
            GITHUB_OUTPUT: out,
            GITHUB_STEP_SUMMARY: summary,
        },
    });
    return { status: r.status, stderr: r.stderr + r.stdout, output: readFileSync(out, 'utf8'), summary: readFileSync(summary, 'utf8') };
}

describe('runtime-cell-base-release.yml: a release whose cell has no applied image', () => {
    it('asks for the image instead of stopping with nothing built', () => {
        const r = runCheck({ event: 'release', target: 'changed' });
        expect(r.status).toBe(0);
        expect(r.output).toContain('proceed=false');
        expect(r.output).toContain('image=needed');
        expect(r.summary).toContain('This run builds the image');
    });

    it('builds nothing for a release from another line than the applied image, and says a person decides', () => {
        const r = runCheck({ event: 'release', target: 'diverged' });
        expect(r.status).toBe(0);
        expect(r.output).toContain('image=diverged');
        expect(r.output).not.toContain('image=needed');
        expect(r.summary).toContain('a person decides');
    });

    it('builds the image of a later main release that carries the applied hotfix squashed, though it does not descend from it', () => {
        const r = runCheck({ event: 'release', target: 'main-with-hotfix', appliedTag: '2.2.26', refName: '2.3.0' });
        expect(r.status).toBe(0);
        expect(r.output).toContain('image=needed');
        expect(r.summary).toContain('carries its cell changes');
    });

    it('builds nothing for a later main release cut before the applied hotfix reached main', () => {
        const r = runCheck({ event: 'release', target: 'main-without-hotfix', appliedTag: '2.2.26', refName: '2.3.0' });
        expect(r.status).toBe(0);
        expect(r.output).toContain('image=diverged');
        expect(r.output).not.toContain('image=needed');
        expect(r.summary).toContain('lacks some of its cell changes');
    });

    it('builds nothing for an earlier release from another line than the applied release image', () => {
        const r = runCheck({ event: 'release', target: 'diverged', appliedTag: '2.3.0', refName: '2.2.27' });
        expect(r.status).toBe(0);
        expect(r.output).toContain('image=diverged');
        expect(r.output).not.toContain('image=needed');
    });

    it('asks for nothing when the applied image is ahead of the release', () => {
        const r = runCheck({ event: 'release', target: 'older' });
        expect(r.status).toBe(0);
        expect(r.output).not.toContain('image=needed');
    });

    it('proceeds to the template when the applied image is the release cell', () => {
        const r = runCheck({ event: 'release', target: 'same' });
        expect(r.status).toBe(0);
        expect(r.output).toContain('proceed=true');
        expect(r.output).not.toContain('image=needed');
    });

    it('by hand with a commit, compares the applied image with that commit, not the ref it runs from', () => {
        const r = runCheck({ event: 'workflow_dispatch', target: 'same', inputCommit: true });
        expect(r.status).toBe(0);
        expect(r.output).toContain('proceed=true');
    });

    it('by hand, still refuses a commit whose cell is not applied', () => {
        const r = runCheck({ event: 'workflow_dispatch', target: 'changed' });
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain('apply this commit');
    });

    it('builds the image through the image workflow and ends red until the cell is out', () => {
        const { jobs } = release();
        expect(jobs.image.uses).toBe('./.github/workflows/runtime-cell-base-image.yml');
        expect(jobs.image.if).toContain("needs.gate.outputs.image == 'needed'");
        expect(Object.keys(jobs.image.secrets ?? {}).sort()).toEqual(
            ['AWS_REGION', 'INFRA_GITHUB_APP_PRIVATE_KEY', 'RUNTIME_IMAGE_PUBLISHER_ROLE_ARN'],
        );
        const notOut = jobs.not_out;
        expect(notOut.if).toContain('always()');
        expect(notOut.if).toContain("needs.gate.outputs.image == 'needed'");
        const run = notOut.steps!.map((s) => s.run ?? '').join('\n');
        expect(run).toContain('exit 1');
        expect(run).toContain('PR_URL');
    });

    it('takes a commit by hand, the one kodus-infra passes after the image apply', () => {
        expect(release().on.workflow_dispatch.inputs.commit).toBeDefined();
    });
});

describe('runtime-cell-base-image.yml: callable by the release', () => {
    it('is a reusable workflow with the inputs, secrets and outputs the release reads', () => {
        const call = image().on.workflow_call;
        expect(call.inputs.environment.required).toBe(true);
        expect(Object.keys(call.secrets).sort()).toEqual(
            ['AWS_REGION', 'INFRA_GITHUB_APP_PRIVATE_KEY', 'RUNTIME_IMAGE_PUBLISHER_ROLE_ARN'],
        );
        expect(call.outputs.pr_url).toBeDefined();
    });

    it('keeps the installer commit default in one place', () => {
        const text = readFileSync(IMAGE, 'utf8');
        const pinned = image().env!.DEFAULT_INSTALLER_COMMIT;
        expect(pinned).toMatch(/^[0-9a-f]{40}$/);
        expect(text.split(pinned).length - 1).toBe(1);
        expect(image().on.workflow_dispatch.inputs.installer_commit.default).toBe('');
    });
});
