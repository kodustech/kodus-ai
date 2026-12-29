/**
 * Real git, a local repository as the remote. The checkout keeps Kodus's own
 * directories to Kodus, and a replayed local diff is written outside it.
 */
import { execFileSync } from 'child_process';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PlatformType } from '@libs/core/domain/enums';

const made: string[] = [];
const written: Array<{ path: string; options: any }> = [];

jest.mock('fs/promises', () => {
    const actual = jest.requireActual('fs/promises');
    return {
        ...actual,
        mkdtemp: async (prefix: string) => {
            const dir = await actual.mkdtemp(prefix);
            made.push(dir);
            return dir;
        },
        writeFile: (path: any, data: any, options: any) => {
            written.push({ path: String(path), options });
            return actual.writeFile(path, data, options);
        },
    };
});

import {
    LocalSandboxService,
    RESERVED_CHECKOUT_DIRS,
} from './local-sandbox.service';

const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 't',
            GIT_AUTHOR_EMAIL: 't@t.invalid',
            GIT_COMMITTER_NAME: 't',
            GIT_COMMITTER_EMAIL: 't@t.invalid',
        },
    }).trim();

describe('local sandbox checkout boundary', () => {
    let remote: string;
    let sha: string;

    beforeAll(async () => {
        remote = await fsp.mkdtemp(join(tmpdir(), 'kodus-boundary-remote-'));
        git(remote, 'init', '-q', '-b', 'main');
        await fsp.mkdir(join(remote, '.kodus-graph'));
        await fsp.writeFile(join(remote, '.kodus-graph', 'x.json'), '{}');
        await fsp.symlink(tmpdir(), join(remote, '_linked'));
        await fsp.writeFile(join(remote, 'a.txt'), 'one\n');
        git(remote, 'add', '-A');
        git(remote, 'commit', '-q', '-m', 'init');
        sha = git(remote, 'rev-parse', 'HEAD');
    });

    afterAll(async () => {
        await fsp.rm(remote, { recursive: true, force: true });
    });

    beforeEach(() => {
        made.length = 0;
        written.length = 0;
    });

    const create = (over: Record<string, unknown> = {}) =>
        new LocalSandboxService({} as any).createSandboxWithRepo({
            cloneUrl: remote,
            branch: 'main',
            platform: PlatformType.GITHUB,
            checkoutSha: sha,
            ...over,
        } as any);

    it('removes the reserved directories the repository holds from the checkout', async () => {
        expect(RESERVED_CHECKOUT_DIRS).toEqual(['.kodus-graph', '_linked']);

        const sandbox = await create();
        try {
            const checkout = made.find((d) => d.includes('kodus-sandbox-'))!;
            expect(existsSync(join(checkout, 'a.txt'))).toBe(true);
            for (const reserved of RESERVED_CHECKOUT_DIRS) {
                expect(
                    await fsp.lstat(join(checkout, reserved)).catch(() => null),
                ).toBeNull();
            }
            // The directory a link pointed to is left alone.
            expect(existsSync(tmpdir())).toBe(true);
        } finally {
            await sandbox.cleanup();
        }
    });

    it('writes the replayed diff outside the checkout, in a new file', async () => {
        const diff = [
            'diff --git a/a.txt b/a.txt',
            '--- a/a.txt',
            '+++ b/a.txt',
            '@@ -1 +1 @@',
            '-one',
            '+two',
            '',
        ].join('\n');

        const sandbox = await create({ unifiedDiff: diff });
        try {
            const checkout = made.find((d) => d.includes('kodus-sandbox-'))!;
            const patch = written.find((w) => w.path.endsWith('local.patch'))!;

            expect(patch).toBeDefined();
            expect(patch.path.startsWith(checkout)).toBe(false);
            expect(patch.path).toContain('kodus-cli-patch-');
            expect(patch.options).toMatchObject({ flag: 'wx' });
            expect(await fsp.readFile(join(checkout, 'a.txt'), 'utf8')).toBe(
                'two\n',
            );
            // No patch file is left in the checkout or behind.
            expect(existsSync(join(checkout, 'local.patch'))).toBe(false);
            expect(existsSync(patch.path)).toBe(false);
        } finally {
            await sandbox.cleanup();
        }
    });
});
