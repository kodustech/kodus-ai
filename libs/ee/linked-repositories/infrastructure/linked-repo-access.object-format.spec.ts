/**
 * A linked repository cloned with real git: its object format is its own, and
 * git refuses to fetch it into a repository of the other one.
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PlatformType } from '@libs/core/domain/enums';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';

import type { ResolvedLinkedRepository } from '../domain/linked-repository.types';
import { LazyLinkedRepoAccess } from './linked-repo-access';

/** Git as a sandbox has it: no user or system configuration. */
const GIT_ENV = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
};

describe.each([
    ['sha1', 'sha1', 1],
    ['sha1', 'sha256', 2],
    ['sha256', 'sha1', 2],
    ['sha256', 'sha256', 1],
])(
    'a sandbox whose git defaults to %s, a linked repository in %s',
    (clientFormat, remoteFormat, clones) => {
        let root: string;
        let remote: string;
        let head: string;

        beforeAll(() => {
            root = mkdtempSync(join(tmpdir(), 'kodus-linked-fmt-'));
            remote = join(root, 'remote');
            const git = (...args: string[]) =>
                execFileSync('git', args, {
                    cwd: root,
                    env: { ...process.env, ...GIT_ENV },
                });
            git(
                'init',
                '-q',
                '-b',
                'main',
                `--object-format=${remoteFormat}`,
                remote,
            );
            writeFileSync(join(remote, 'a.txt'), 'hello\n');
            git('-C', remote, 'add', '.');
            git('-C', remote, 'commit', '-q', '-m', 'one');
            head = git('-C', remote, 'rev-parse', 'HEAD').toString().trim();
        });
        afterAll(() => rmSync(root, { recursive: true, force: true }));

        const access = (ran: string[], throws = false) =>
            new LazyLinkedRepoAccess({
                resolved: [],
                warnings: [],
                getCloneParams: async () => null,
                sandbox: {
                    run: (cmd: string) =>
                        new Promise((resolve, reject) => {
                            ran.push(cmd);
                            execFile(
                                'sh',
                                ['-c', cmd],
                                {
                                    env: {
                                        ...process.env,
                                        ...GIT_ENV,
                                        GIT_DEFAULT_HASH: clientFormat,
                                    },
                                },
                                (error, stdout, stderr) => {
                                    const exitCode = error
                                        ? Number(error.code)
                                        : 0;
                                    if (error && throws)
                                        reject(
                                            Object.assign(
                                                new Error(
                                                    `exit status ${exitCode}`,
                                                ),
                                                { stdout, stderr },
                                            ),
                                        );
                                    else resolve({ exitCode, stdout, stderr });
                                },
                            );
                        }),
                } as unknown as SandboxInstance,
            });
        const clone = (ran: string[], ref: string, throws = false) => {
            const rootPath = join(root, `linked-${ran.length}-${throws}`);
            return {
                rootPath,
                result: (access(ran, throws) as any).tryClone(
                    {
                        fullName: 'acme/shared',
                        rootPath,
                    } as ResolvedLinkedRepository,
                    {
                        url: `file://${remote}`,
                        authToken: '',
                        platform: PlatformType.GITHUB,
                    },
                    ref,
                ),
            };
        };
        const inits = (ran: string[]) =>
            ran.filter((cmd) => cmd.includes('git init'));

        it.each([
            ['returns', false],
            ['throws', true],
        ])(
            'clones it, starting over only when git refuses the format (a sandbox that %s a failure)',
            async (_label, throws) => {
                const ran: string[] = [];
                const { rootPath, result } = clone(ran, 'main', throws);
                expect(await result).toEqual({ ok: true });
                expect(existsSync(join(rootPath, 'a.txt'))).toBe(true);
                expect(inits(ran)).toHaveLength(clones);
            },
        );

        // Read as a ref name in a repository of the other format, which git reports as a ref that is not there.
        if (remoteFormat === 'sha256') {
            it('clones a full commit id in its own format from the first attempt', async () => {
                const ran: string[] = [];
                const { rootPath, result } = clone(ran, head);
                expect(await result).toEqual({ ok: true });
                expect(existsSync(join(rootPath, 'a.txt'))).toBe(true);
                expect(inits(ran)).toHaveLength(1);
            });
        }

        it('does not start over for a ref that is not there', async () => {
            const ran: string[] = [];
            const answer = await clone(ran, 'no-such-branch').result;
            expect(answer.ok).toBe(false);
            expect(answer.error).toContain('no-such-branch');
            expect(answer).not.toHaveProperty('output');
            expect(inits(ran)).toHaveLength(1);
        });
    },
);
