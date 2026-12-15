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
    /** How many times the checkout started over in the server's format. */
    let startedOver: jest.SpyInstance;
    const restarts = () =>
        startedOver.mock.calls.filter(([arg]) =>
            /checking out again/.test(String(arg?.message)),
        ).length;
    const checkout = (cloneUrl: string) => {
        const service = new LocalSandboxService({} as any);
        startedOver = jest.spyOn((service as any).logger, 'warn');
        return service.createSandboxWithRepo({
            cloneUrl,
            branch: 'feature',
            prNumber: 1,
            platform: PlatformType.GITHUB,
        } as any);
    };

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
        // The worker's own git configuration, through the home the sandbox
        // keeps: `git init` there creates SHA-256 repositories.
        const home = mkdtempSync(join(tmpdir(), 'kodus-home-'));
        writeFileSync(
            join(home, '.gitconfig'),
            '[init]\n\tdefaultObjectFormat = sha256\n',
        );
        process.env.HOME = home;
        const sandbox = await checkout(sha1Remote);
        try {
            const out = await sandbox.run(
                'git rev-parse --show-object-format && cat a.txt',
            );
            expect(out.exitCode).toBe(0);
            expect(out.stdout).toContain('sha1');
            expect(out.stdout).toContain('hello');
            // The worker's git really did start in SHA-256, so the checkout
            // started over once, in SHA-1.
            expect(restarts()).toBe(1);
        } finally {
            await sandbox.cleanup();
        }
    });

    it('starts over when a protocol v0 server refuses without naming a format', async () => {
        // A server that does not pass `Git-Protocol` on answers v0, and git
        // then says "Server does not support this repository's object format".
        const home = mkdtempSync(join(tmpdir(), 'kodus-home-'));
        writeFileSync(join(home, '.gitconfig'), '[protocol]\n\tversion = 0\n');
        process.env.HOME = home;
        const sandbox = await checkout(sha256Remote);
        try {
            const out = await sandbox.run('git rev-parse --show-object-format');
            expect(out.stdout.trim()).toBe('sha256');
            expect(restarts()).toBe(1);
        } finally {
            await sandbox.cleanup();
        }
    });

    it('starts over in SHA-1 when a SHA-256 worker meets a SHA-1 server on protocol v0', async () => {
        const home = mkdtempSync(join(tmpdir(), 'kodus-home-'));
        writeFileSync(
            join(home, '.gitconfig'),
            '[init]\n\tdefaultObjectFormat = sha256\n[protocol]\n\tversion = 0\n',
        );
        process.env.HOME = home;
        const sandbox = await checkout(sha1Remote);
        try {
            const out = await sandbox.run('git rev-parse --show-object-format');
            expect(out.stdout.trim()).toBe('sha1');
            expect(restarts()).toBe(1);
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
            expect(restarts()).toBe(1);
        } finally {
            await sandbox.cleanup();
        }
    });

    it('recognises the refusal on a host whose git speaks another language', async () => {
        process.env.LANG = 'de_DE.UTF-8';
        process.env.LC_ALL = 'de_DE.UTF-8';
        const sandbox = await checkout(sha256Remote);
        expect(restarts()).toBe(1);
        await sandbox.cleanup();
    });

    it('does not retry a failure that is not about the object format', async () => {
        const gone = join(root, 'does-not-exist.git');
        const err = await checkout(gone).catch((e) => e);
        expect(String(err?.message)).not.toMatch(/mismatched algorithms/);
        expect(String(err?.message)).toMatch(/fetch/);
        expect(restarts()).toBe(0);
    });
});
