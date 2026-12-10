/**
 * #2960: a repository whose objects are SHA-256 cannot be fetched into the
 * SHA-1 repository `git init` creates by default.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PlatformType } from '@libs/core/domain/enums';
import { LocalSandboxService } from './local-sandbox.service';

jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: false },
}));
// The address guard judges network hosts; this spec clones from a local path.
jest.mock('@libs/llm/gateway-address-guard', () => ({
    ...jest.requireActual('@libs/llm/gateway-address-guard'),
    withJudgedGitRedirects: async (url: string, _a: unknown, run: any) => ({
        url,
        pin: [],
        result: await run(url, []),
    }),
}));

const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
        cwd,
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 't',
            GIT_AUTHOR_EMAIL: 't@t',
            GIT_COMMITTER_NAME: 't',
            GIT_COMMITTER_EMAIL: 't@t',
        },
    })
        .toString()
        .trim();

describe.each(['sha1', 'sha256'])(
    'sandbox checkout of a %s repository',
    (format) => {
        let root: string;
        let remote: string;
        let headSha: string;

        beforeAll(() => {
            root = mkdtempSync(join(tmpdir(), 'kodus-objfmt-'));
            remote = join(root, 'remote.git');
            git(
                root,
                'init',
                '-q',
                '--bare',
                `--object-format=${format}`,
                remote,
            );
            const work = join(root, 'work');
            git(root, 'init', '-q', `--object-format=${format}`, work);
            writeFileSync(join(work, 'a.txt'), 'hello\n');
            git(work, 'add', '.');
            git(work, 'commit', '-q', '-m', 'one');
            headSha = git(work, 'rev-parse', 'HEAD');
            git(work, 'push', '-q', remote, 'HEAD:refs/pull/1/head');
        });
        afterAll(() => rmSync(root, { recursive: true, force: true }));

        it('checks out the pull request head', async () => {
            const sandbox = await new LocalSandboxService(
                {} as any,
            ).createSandboxWithRepo({
                cloneUrl: remote,
                branch: 'feature',
                prNumber: 1,
                platform: PlatformType.GITHUB,
            } as any);
            try {
                expect(headSha).toHaveLength(format === 'sha256' ? 64 : 40);
                const out = await sandbox.run(
                    'git rev-parse HEAD && cat a.txt',
                );
                expect(out.exitCode).toBe(0);
                expect(out.stdout).toContain(headSha);
                expect(out.stdout).toContain('hello');
            } finally {
                await sandbox.cleanup();
            }
        });
    },
);

describe('sandbox checkout when the object format is refused (#2960)', () => {
    let root: string;
    let sha1Remote: string;
    let sha256Remote: string;
    const saved = { ...process.env };

    const make = (name: string, format: string) => {
        const bare = join(root, `${name}.git`);
        git(root, 'init', '-q', '--bare', `--object-format=${format}`, bare);
        const work = join(root, `${name}-work`);
        git(root, 'init', '-q', `--object-format=${format}`, work);
        writeFileSync(join(work, 'a.txt'), 'hello\n');
        git(work, 'add', '.');
        git(work, 'commit', '-q', '-m', 'one');
        git(work, 'push', '-q', bare, 'HEAD:refs/pull/1/head');
        return bare;
    };
    const checkout = (cloneUrl: string) =>
        new LocalSandboxService({} as any).createSandboxWithRepo({
            cloneUrl,
            branch: 'feature',
            prNumber: 1,
            platform: PlatformType.GITHUB,
        } as any);

    beforeAll(() => {
        root = mkdtempSync(join(tmpdir(), 'kodus-objfmt2-'));
        sha1Remote = make('one', 'sha1');
        sha256Remote = make('two', 'sha256');
    });
    afterEach(() => {
        process.env = { ...saved };
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it('reads a SHA-1 remote when the worker git defaults to SHA-256 (Git 3.0, or init.defaultObjectFormat)', async () => {
        process.env.GIT_CONFIG_COUNT = '1';
        process.env.GIT_CONFIG_KEY_0 = 'init.defaultObjectFormat';
        process.env.GIT_CONFIG_VALUE_0 = 'sha256';
        const sandbox = await checkout(sha1Remote);
        try {
            const out = await sandbox.run(
                'git rev-parse --show-object-format && cat a.txt',
            );
            expect(out.exitCode).toBe(0);
            expect(out.stdout).toContain('sha1');
            expect(out.stdout).toContain('hello');
        } finally {
            await sandbox.cleanup();
        }
    });

    it('still disables hooks in the repository it starts over in', async () => {
        const sandbox = await checkout(sha256Remote);
        try {
            const out = await sandbox.run(
                'git config core.hooksPath && git rev-parse --show-object-format',
            );
            expect(out.stdout.trim().split('\n')).toEqual([
                '/dev/null',
                'sha256',
            ]);
        } finally {
            await sandbox.cleanup();
        }
    });

    it('recognises the refusal on a host whose git speaks another language', async () => {
        process.env.LANG = 'de_DE.UTF-8';
        process.env.LC_ALL = 'de_DE.UTF-8';
        const sandbox = await checkout(sha256Remote);
        await sandbox.cleanup();
    });

    it('does not retry a failure that is not about the object format', async () => {
        const gone = join(root, 'does-not-exist.git');
        const err = await checkout(gone).catch((e) => e);
        expect(String(err?.message)).not.toMatch(/mismatched algorithms/);
        expect(String(err?.message)).toMatch(/fetch/);
    });
});
