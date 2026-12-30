import { execFile } from 'child_process';
import { promisify } from 'util';

import type { RepoReader } from '../application/recipe-author/repo-reader';
import { COMMIT_SHA_PATTERN } from '@libs/runtime/contracts/commit-sha';

const run = promisify(execFile);
const SHA = COMMIT_SHA_PATTERN;

/**
 * A RepoReader over a local git checkout at one commit, for the eval and the
 * dev stub: `git ls-tree` and `git show <sha>:<path>`, never the working tree.
 * Paths reach here already checked by repoPath; git gets them as arguments,
 * never through a shell.
 */
export class LocalGitRepoReader implements RepoReader {
    constructor(
        private readonly dir: string,
        private readonly sha: string,
    ) {
        if (!SHA.test(sha)) throw new Error('LocalGitRepoReader needs a full commit');
    }

    /** Every file path at the commit, in one `ls-tree -r`; a failure throws, so it is never read as an empty tree. */
    async paths(): Promise<string[]> {
        const { stdout } = await run('git', ['-C', this.dir, 'ls-tree', '-r', '-z', '--name-only', this.sha], {
            maxBuffer: 64 * 1024 * 1024,
        });
        return stdout.split('\0').filter(Boolean).sort();
    }

    async list(dir: string): Promise<string[]> {
        try {
            const { stdout } = await run('git', ['-C', this.dir, 'ls-tree', '-z', this.sha, dir ? `${dir}/` : ''].filter(Boolean), {
                maxBuffer: 8 * 1024 * 1024,
            });
            return stdout
                .split('\0')
                .filter(Boolean)
                .map((line) => {
                    const [meta, path] = line.split('\t');
                    const name = path.slice(dir ? dir.length + 1 : 0);
                    return meta.split(' ')[1] === 'tree' ? `${name}/` : name;
                })
                .sort();
        } catch {
            // Eval and dev stub only: git exits non-zero for a directory not at the commit.
            return [];
        }
    }

    async read(path: string, maxBytes: number): Promise<string | null> {
        try {
            const spec = `${this.sha}:${path}`;
            const { stdout: type } = await run('git', ['-C', this.dir, 'cat-file', '-t', spec]);
            if (type.trim() !== 'blob') return null;
            const { stdout: size } = await run('git', ['-C', this.dir, 'cat-file', '-s', spec]);
            const { stdout } = await run('git', ['-C', this.dir, 'cat-file', 'blob', spec], { maxBuffer: Number(size) + 1024, encoding: 'buffer' as any });
            const buf = stdout as unknown as Buffer;
            return buf.subarray(0, maxBytes).toString('utf8');
        } catch {
            // Eval and dev stub only: git exits non-zero for a path not at the commit.
            return null;
        }
    }
}
