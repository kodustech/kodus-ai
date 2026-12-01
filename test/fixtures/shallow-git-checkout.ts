import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * A real Git remote and the shallow checkouts a graph job's sandbox makes of
 * it, for tests of the git commands the graph jobs run in the sandbox.
 */
export class ShallowGitCheckouts {
    readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-checkout-'));
    readonly remote = path.join(this.dir, 'remote');

    constructor() {
        fs.mkdirSync(this.remote);
        this.git(this.remote, 'init', '-q', '-b', 'main');
        this.git(this.remote, 'config', 'user.email', 'dev@example.test');
        this.git(this.remote, 'config', 'user.name', 'Dev');
        this.git(this.remote, 'config', 'commit.gpgsign', 'false');
    }

    git(cwd: string, ...args: string[]): string {
        return execFileSync('git', args, { cwd, stdio: 'pipe' })
            .toString()
            .trim();
    }

    /** Commits one file on the remote's main and returns the new SHA. */
    commit(name: string): string {
        fs.writeFileSync(path.join(this.remote, `${name}.ts`), name);
        this.git(this.remote, 'add', '.');
        this.git(this.remote, 'commit', '-qm', name);
        return this.git(this.remote, 'rev-parse', 'HEAD');
    }

    /** E2BSandboxService.cloneRepository's fetch for a branch checkout. */
    clone(depth: number): string {
        const repo = fs.mkdtempSync(path.join(this.dir, 'checkout-'));
        this.git(repo, 'init', '-q');
        this.git(
            repo,
            'fetch',
            '-q',
            `--depth=${depth}`,
            `file://${this.remote}`,
            'refs/heads/main:cli-head',
        );
        this.git(repo, 'checkout', '-q', 'cli-head');
        return repo;
    }

    /**
     * Runs commands in `repoDir` the way E2B's commands.run does: a non-zero
     * exit rejects (CommandExitError) instead of resolving with exitCode.
     */
    e2bRun(): (
        command: string,
    ) => Promise<{ stdout: string; stderr: string; exitCode: number }> {
        return (command) =>
            new Promise((resolve, reject) =>
                execFile('sh', ['-c', command], (error, stdout, stderr) =>
                    error
                        ? reject(
                              Object.assign(
                                  new Error(`exit status ${error.code}`),
                                  { exitCode: error.code, stderr },
                              ),
                          )
                        : resolve({ stdout, stderr, exitCode: 0 }),
                ),
            );
    }

    remove(): void {
        fs.rmSync(this.dir, { recursive: true, force: true });
    }
}
