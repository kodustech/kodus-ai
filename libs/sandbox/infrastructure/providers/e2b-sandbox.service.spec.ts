import { execFileSync } from 'node:child_process';
import * as sandboxContract from '@libs/sandbox/domain/contracts/sandbox.provider';
jest.mock('@libs/sandbox/domain/contracts/sandbox.provider', () => {
    const actual = jest.requireActual(
        '@libs/sandbox/domain/contracts/sandbox.provider',
    );
    return {
        ...actual,
        sandboxSetupDetails: jest.fn(actual.sandboxSetupDetails),
    };
});

import { PlatformType } from '@libs/core/domain/enums';

// The real `e2b` SDK does not resolve to a usable class under jest (its ESM
// export leaves CommandExitError undefined), which breaks the `instanceof`
// check in runCmd. Provide a real class shared by BOTH the source-under-test
// and this spec so the normalization branch can be exercised.
jest.mock('e2b', () => {
    class CommandExitError extends Error {
        stdout: string;
        stderr: string;
        private readonly code: number;
        get exitCode() {
            return this.code;
        }
        constructor(o: {
            stdout: string;
            stderr: string;
            exitCode: number;
            error?: string;
        }) {
            super(o.error ?? 'command exited non-zero');
            this.stdout = o.stdout;
            this.stderr = o.stderr;
            this.code = o.exitCode;
        }
    }
    return { CommandExitError, Sandbox: class {} };
});

import { CommandExitError, Sandbox } from 'e2b';
import { classifyGraphJobError } from '@libs/code-review/workflow/graph-job-failure';
import { ErrorClassification } from '@libs/core/workflow/domain/enums/error-classification.enum';

import {
    E2BSandboxService,
    buildE2BRemoteCommands,
    fixedIpReasonFrom,
    syncE2BSandboxRepo,
} from './e2b-sandbox.service';
import { FixedEgressIpUnavailableError } from '@libs/sandbox/domain/egress-plan';
import type { CreateSandboxParams } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { readWithinRootCommand } from './read-within-root';
import { ShallowGitCheckouts } from '../../../../test/fixtures/shallow-git-checkout';

const REPO_DIR = '/home/user/repo';

/**
 * Mutation-killing tests for the deterministic logic in e2b-sandbox.service:
 *   - buildAuthHeader   (private git-over-HTTPS Authorization builder)
 *   - buildRemoteCommands / buildE2BRemoteCommands (read-only sandbox tools)
 *
 * These assert exact command strings, exact return literals, branch boundaries,
 * and error/fallback behaviour so a plausible regression makes a test fail.
 */

// ---------------------------------------------------------------------------
// buildAuthHeader
// ---------------------------------------------------------------------------
describe('E2BSandboxService.buildAuthHeader', () => {
    const service = new E2BSandboxService({} as any);
    const build = (platform: PlatformType, token: string, username?: string) =>
        (service as any).buildAuthHeader(platform, token, username) as string;

    // Decode the base64 payload back to the `user:secret` pair.
    const decode = (header: string) => {
        expect(header.startsWith('Authorization: Basic ')).toBe(true);
        return Buffer.from(
            header.replace('Authorization: Basic ', ''),
            'base64',
        ).toString('utf8');
    };

    it('emits the exact header for GitHub (x-access-token user)', () => {
        const header = build(PlatformType.GITHUB, 'ghtok');
        expect(header).toBe(
            `Authorization: Basic ${Buffer.from('x-access-token:ghtok').toString('base64')}`,
        );
        expect(decode(header)).toBe('x-access-token:ghtok');
    });

    it('uses oauth2 for GitLab', () => {
        expect(decode(build(PlatformType.GITLAB, 'gltok'))).toBe(
            'oauth2:gltok',
        );
    });

    it('uses oauth2 for Azure Repos', () => {
        expect(decode(build(PlatformType.AZURE_REPOS, 'aztok'))).toBe(
            'oauth2:aztok',
        );
    });

    it('falls back to x-access-token for any unlisted platform (default branch)', () => {
        // FORGEJO hits the default case — proves the default is x-access-token,
        // not oauth2 and not a throw.
        expect(decode(build(PlatformType.FORGEJO, 'fjtok'))).toBe(
            'x-access-token:fjtok',
        );
        expect(decode(build(PlatformType.INTERNAL, 'intok'))).toBe(
            'x-access-token:intok',
        );
    });

    describe('Bitbucket', () => {
        it('uses the literal x-bitbucket-api-token-auth for ATATT tokens, ignoring the username', () => {
            expect(
                decode(
                    build(PlatformType.BITBUCKET, 'ATATTsecret', 'ignored@me'),
                ),
            ).toBe('x-bitbucket-api-token-auth:ATATTsecret');
        });

        it('does not throw for an ATATT token even without a username', () => {
            expect(decode(build(PlatformType.BITBUCKET, 'ATATTsecret'))).toBe(
                'x-bitbucket-api-token-auth:ATATTsecret',
            );
        });

        it('uses the account username for classic app passwords (non-ATATT)', () => {
            expect(
                decode(build(PlatformType.BITBUCKET, 'apppass', 'alice')),
            ).toBe('alice:apppass');
        });

        it('treats a near-miss prefix (ATAT, one T short) as a classic token requiring a username', () => {
            // Boundary for startsWith('ATATT'): 'ATAT' must NOT be the API-token path.
            expect(
                decode(build(PlatformType.BITBUCKET, 'ATATshort', 'bob')),
            ).toBe('bob:ATATshort');
        });

        it('throws when a non-ATATT token has no username', () => {
            expect(() => build(PlatformType.BITBUCKET, 'apppass')).toThrow(
                'Bitbucket authentication requires a username (app password) or an Atlassian API token, but neither was provided.',
            );
        });

        it('throws for a near-miss ATAT prefix with no username', () => {
            expect(() => build(PlatformType.BITBUCKET, 'ATATshort')).toThrow(
                /requires a username/,
            );
        });
    });
});

// ---------------------------------------------------------------------------
// buildE2BRemoteCommands (also reached via buildRemoteCommands)
// ---------------------------------------------------------------------------
describe('buildE2BRemoteCommands', () => {
    // A fake E2B sandbox whose commands.run we drive per-test.
    const makeSandbox = (run: jest.Mock) => ({ commands: { run } }) as any;

    beforeEach(() => {
        jest.clearAllMocks();
    });

    const exitError = (
        stdout: string,
        stderr: string,
        exitCode: number,
    ): CommandExitError =>
        new CommandExitError({
            stdout,
            stderr,
            exitCode,
            error: '',
        } as any);

    /**
     * `exec` runs in the background and is awaited through its handle, so it
     * can be stopped mid-stream. `chunks` are delivered to onStdout before
     * `run` resolves; `outcome` is what `wait()` settles with.
     */
    const backgroundRun = (
        outcome: { stdout: string; stderr?: string; exitCode: number } | Error,
        chunks: Array<string | { stderr: string }> = [],
        // E2B streams output while the command runs, after `run` returned the
        // handle; `late` delivers the chunks then instead of before.
        { late = false }: { late?: boolean } = {},
    ) => {
        const kill = jest.fn().mockResolvedValue(true);
        const disconnect = jest.fn().mockResolvedValue(undefined);
        const out = chunks.filter((c): c is string => typeof c === 'string');
        const err = chunks
            .filter((c): c is { stderr: string } => typeof c !== 'string')
            .map((c) => c.stderr);
        const run = jest.fn(async (_cmd: string, opts: any) => {
            const deliver = () => {
                for (const c of chunks) {
                    if (typeof c === 'string') opts.onStdout?.(c);
                    else opts.onStderr?.(c.stderr);
                }
            };
            if (!late) deliver();
            return {
                kill,
                disconnect,
                stdout: out.join(''),
                stderr: err.join(''),
                exitCode: undefined,
                wait: async () => {
                    if (late) deliver();
                    if (outcome instanceof Error) throw outcome;
                    return outcome;
                },
            };
        });
        return { run, kill, disconnect };
    };

    describe('runCmd normalization', () => {
        it('returns the CommandExitError fields as a plain result instead of throwing (via exec)', async () => {
            const { run } = backgroundRun(exitError('out', 'boom', 3));
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            const res = await rc.exec('do-thing');
            expect(res).toEqual({ stdout: 'out', stderr: 'boom', exitCode: 3 });
        });

        it('re-throws a non-CommandExitError error (via exec)', async () => {
            const run = jest.fn().mockRejectedValue(new Error('network down'));
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await expect(rc.exec('do-thing')).rejects.toThrow('network down');
        });
    });

    describe('resolveRepoPath guards (via read)', () => {
        it('rejects absolute paths', async () => {
            const rc = buildE2BRemoteCommands(makeSandbox(jest.fn()));
            await expect(rc.read('/etc/passwd', 0, 0)).rejects.toThrow(
                'Absolute paths are not allowed',
            );
        });

        it('rejects ".." traversal', async () => {
            const rc = buildE2BRemoteCommands(makeSandbox(jest.fn()));
            await expect(rc.read('../secret', 0, 0)).rejects.toThrow(
                'Path traversal using ".." is not allowed',
            );
        });

        it('rejects a grep path outside the checkout before running rg', async () => {
            const run = jest.fn();
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await expect(rc.grep('TOKEN', '../secret')).rejects.toThrow(
                'Path traversal using ".." is not allowed',
            );
            await expect(rc.grep('TOKEN', '/etc')).rejects.toThrow(
                'Absolute paths are not allowed',
            );
            expect(run).not.toHaveBeenCalled();
        });

        it('accepts a plain relative path (no throw)', async () => {
            const run = jest
                .fn()
                .mockResolvedValue({ stdout: 'x', stderr: '', exitCode: 0 });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await expect(rc.read('src/a.ts', 0, 0)).resolves.toBe('x');
        });

        it.each([
            'app/[...slug]/page.tsx',
            'app/(..)photo/page.tsx',
            'src/foo..bar.ts',
        ])('reads %p, whose ".." is part of a file name', async (routePath) => {
            const run = jest
                .fn()
                .mockResolvedValue({ stdout: 'x', stderr: '', exitCode: 0 });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await expect(rc.read(routePath, 0, 0)).resolves.toBe('x');
            await expect(rc.grep('x', routePath)).resolves.toBe('x');
        });

        it.each(['a/../../secret', '..\\secret', 'app/[...slug]/../../x'])(
            'rejects %p, which has a ".." segment',
            async (escapePath) => {
                const run = jest.fn();
                const rc = buildE2BRemoteCommands(makeSandbox(run));
                await expect(rc.read(escapePath, 0, 0)).rejects.toThrow(
                    'Path traversal using ".." is not allowed',
                );
                expect(run).not.toHaveBeenCalled();
            },
        );

        it('reads under a linked root whose name holds ".."', async () => {
            const run = jest
                .fn()
                .mockResolvedValue({ stdout: 'x', stderr: '', exitCode: 0 });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await expect(
                rc.read('src/a.ts', 0, 0, '/home/user/_linked/acme_shop..web'),
            ).resolves.toBe('x');
            await expect(
                rc.read('src/a.ts', 0, 0, '/home/user/_linked/../repo'),
            ).rejects.toThrow('Not a repository root of this sandbox');
        });
    });

    describe('grep', () => {
        it('builds the rg command against REPO_DIR and returns stdout when present', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: 'a.ts:1:hit',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            const out = await rc.grep('needle', 'src');
            expect(out).toBe('a.ts:1:hit');
            expect(run).toHaveBeenCalledWith(
                `cd ${REPO_DIR} && rg --no-heading -n -e 'needle' -- 'src'`,
                { timeoutMs: 30_000 },
            );
        });

        it('appends the --glob argument when a glob is given', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: 'x',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await rc.grep('needle', 'src', '*.ts');
            expect(run).toHaveBeenCalledWith(
                `cd ${REPO_DIR} && rg --no-heading -n --glob '*.ts' -e 'needle' -- 'src'`,
                { timeoutMs: 30_000 },
            );
        });

        it('escapes single quotes in pattern, path and glob', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: 'x',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await rc.grep("a'b", "d'ir", "*'.ts");
            expect(run).toHaveBeenCalledWith(
                `cd ${REPO_DIR} && rg --no-heading -n --glob '*'\\''.ts' -e 'a'\\''b' -- 'd'\\''ir'`,
                { timeoutMs: 30_000 },
            );
        });

        it('never lets a pattern starting with "-" become an rg option', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: '',
                stderr: '',
                exitCode: 1,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await rc.grep('--pre=sh', 'src');
            expect(run.mock.calls[0][0]).toBe(
                `cd ${REPO_DIR} && rg --no-heading -n -e '--pre=sh' -- 'src'`,
            );
        });

        it("returns 'No matches found.' on rg exit 1 with empty stdout", async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: '',
                stderr: '',
                exitCode: 1,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            expect(await rc.grep('x', 'src')).toBe('No matches found.');
        });

        it("returns 'No matches found.' at the boundary exit 1 even with stderr (>=2 is false)", async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: '',
                stderr: 'some warning',
                exitCode: 1,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            expect(await rc.grep('x', 'src')).toBe('No matches found.');
        });

        it('returns the error string at the boundary exit 2 with stderr and empty stdout', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: '',
                stderr: 'regex parse error',
                exitCode: 2,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            expect(await rc.grep('x', 'src')).toBe('Error: regex parse error');
        });

        it("returns 'No matches found.' when exit >=2 but stderr is empty", async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: '',
                stderr: '',
                exitCode: 2,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            expect(await rc.grep('x', 'src')).toBe('No matches found.');
        });

        it('returns stdout even when exitCode >=2 and stderr is set (stdout wins)', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: 'partial hit',
                stderr: 'noise',
                exitCode: 2,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            expect(await rc.grep('x', 'src')).toBe('partial hit');
        });
    });

    describe('read', () => {
        it('does not follow a symlink out of the checkout', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: 'x',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await rc.read('notes.txt', 0, 0);
            const cmd = run.mock.calls[0][0] as string;
            expect(cmd).toContain('Symlink detected, refusing to follow');
            expect(cmd).toContain('Path escapes repo boundary');
        });

        it('uses cat when start and end are both 0 (whole file)', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: 'file body',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            const out = await rc.read('src/a.ts', 0, 0);
            expect(out).toBe('file body');
            expect(run).toHaveBeenCalledWith(
                readWithinRootCommand(`${REPO_DIR}/src/a.ts`, REPO_DIR, 0, 0),
                {
                    timeoutMs: 10_000,
                },
            );
        });

        it('uses sed with the exact line range for a normal window', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: 'lines',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await rc.read('src/a.ts', 2, 10);
            expect(run).toHaveBeenCalledWith(
                readWithinRootCommand(`${REPO_DIR}/src/a.ts`, REPO_DIR, 2, 10),
                { timeoutMs: 10_000 },
            );
        });

        it('clamps start below 1 up to 1 (start=0 with non-zero end)', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: 'lines',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await rc.read('src/a.ts', 0, 5);
            expect(run).toHaveBeenCalledWith(
                readWithinRootCommand(`${REPO_DIR}/src/a.ts`, REPO_DIR, 1, 5),
                { timeoutMs: 10_000 },
            );
        });

        it('keeps start=1 unchanged (boundary of the clamp)', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: 'lines',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await rc.read('src/a.ts', 1, 5);
            expect(run).toHaveBeenCalledWith(
                readWithinRootCommand(`${REPO_DIR}/src/a.ts`, REPO_DIR, 1, 5),
                { timeoutMs: 10_000 },
            );
        });

        it('escapes single quotes in the resolved path', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: 'x',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await rc.read("src/o'brien.ts", 0, 0);
            expect(run.mock.calls[0][0]).toContain(
                `f='${REPO_DIR}/src/o'\\''brien.ts'`,
            );
        });

        it('throws the trimmed stderr when stdout is empty and stderr is set', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: '',
                stderr: '  sed: No such file or directory\n',
                exitCode: 2,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await expect(rc.read('missing.ts', 0, 0)).rejects.toThrow(
                'sed: No such file or directory',
            );
        });

        it('returns empty string (no throw) when stdout and stderr are both empty', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: '',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await expect(rc.read('empty.ts', 0, 0)).resolves.toBe('');
        });

        it('warns via the logger on an empty read, with the untrusted path in the message', async () => {
            const warn = jest.fn();
            const run = jest.fn().mockResolvedValue({
                stdout: '',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run), {
                logger: { warn } as any,
                logContext: 'TestCtx',
                logMetadata: { prKey: 'PR-1' },
            });
            await rc.read('empty.ts', 0, 0);
            expect(warn).toHaveBeenCalledTimes(1);
            const arg = warn.mock.calls[0][0];
            expect(arg.context).toBe('TestCtx');
            expect(arg.metadata).toMatchObject({
                prKey: 'PR-1',
                path: 'empty.ts',
                exitCode: 0,
            });
        });

        it('does NOT warn when stdout is non-empty', async () => {
            const warn = jest.fn();
            const run = jest.fn().mockResolvedValue({
                stdout: 'has content',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run), {
                logger: { warn } as any,
            });
            await rc.read('a.ts', 0, 0);
            expect(warn).not.toHaveBeenCalled();
        });
    });

    describe('listDir', () => {
        // These two used to pin the opposite of each behaviour below, which is
        // why the divergence survived: the listing was asserted ABSOLUTE while
        // every caller compares repo-relative paths, and a permission error was
        // asserted to come back as an empty listing. `RepoLookup.exists` reads
        // an empty listing as "the file is not there", so both were bugs with a
        // test holding them in place (issue #1826).
        it('cds into the repo and lists RELATIVE paths, like grep does', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: 'src/a.ts\nsrc/b.ts',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            const out = await rc.listDir('src', 3);
            expect(out).toBe('src/a.ts\nsrc/b.ts');
            expect(run).toHaveBeenCalledWith(
                `cd ${REPO_DIR} && [ -e 'src' ] && find 'src' -maxdepth 3 -type f`,
                { timeoutMs: 30_000 },
            );
        });

        it('anchors a path starting with "-" so find reads it as a path', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: '',
                stderr: '',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            await rc.listDir('-delete', 2);
            expect(run.mock.calls[0][0]).toBe(
                `cd ${REPO_DIR} && [ -e './-delete' ] && find './-delete' -maxdepth 2 -type f`,
            );
        });

        it('answers an empty listing for a path that is simply not there', async () => {
            // The `[ -e ]` guard short-circuits: exit 1, and NO stderr.
            const run = jest.fn().mockResolvedValue({
                stdout: '',
                stderr: '',
                exitCode: 1,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            expect(await rc.listDir('nope', 1)).toBe('');
        });

        it('reports a failure as an error instead of an empty listing', async () => {
            const run = jest.fn().mockResolvedValue({
                stdout: '',
                stderr: 'find: permission denied',
                exitCode: 1,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            expect(await rc.listDir('src', 1)).toBe(
                'Error: find: permission denied',
            );
        });
    });

    describe('exec', () => {
        it('prefixes the command with cd REPO_DIR and returns separated streams', async () => {
            const { run, kill } = backgroundRun({
                stdout: 'ok',
                stderr: 'warn',
                exitCode: 0,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            const res = await rc.exec('git status');
            expect(res).toEqual({ stdout: 'ok', stderr: 'warn', exitCode: 0 });
            expect(run).toHaveBeenCalledWith(
                `cd ${REPO_DIR} && git status`,
                expect.objectContaining({
                    background: true,
                    timeoutMs: 30_000,
                }),
            );
            expect(kill).not.toHaveBeenCalled();
        });

        it('defaults a falsy stderr to an empty string', async () => {
            const { run } = backgroundRun({
                stdout: 'ok',
                stderr: undefined,
                exitCode: 5,
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));
            const res = await rc.exec('cmd');
            expect(res).toEqual({ stdout: 'ok', stderr: '', exitCode: 5 });
        });

        // A conversation `git log -p` printed 424 MB; E2B buffered all of it
        // in the worker before the guards froze on it (Nov 2026).
        it('stops a command whose stdout passes the cap and keeps only the head', async () => {
            const line = 'x'.repeat(99) + '\n';
            const chunk = line.repeat(10_000); // 1 MB
            const chunks = Array.from({ length: 5 }, () => chunk);
            const { run, kill } = backgroundRun(
                exitError(chunks.join(''), '', -1),
                chunks,
            );
            const warn = jest.fn();
            const rc = buildE2BRemoteCommands(makeSandbox(run), {
                logger: { warn } as any,
            });

            const res = await rc.exec('git log -p --token=SECRET_CANARY');

            expect(kill).toHaveBeenCalledTimes(1);
            // 2,000,000 characters end on a newline, which the cut drops.
            expect(res).toEqual({
                stdout: line.repeat(20_000).slice(0, -1),
                stderr: '',
                exitCode: -1,
                truncated: true,
            });
            expect(warn).toHaveBeenCalledTimes(1);
            // The program only: an argument can carry a token.
            expect(warn.mock.calls[0][0].metadata).toEqual({
                program: 'git',
                maxChars: 2_000_000,
            });
            expect(JSON.stringify(warn.mock.calls)).not.toContain(
                'SECRET_CANARY',
            );
        });

        it('stops a command whose output arrives after run returned', async () => {
            const line = 'z'.repeat(99) + '\n';
            const chunks = Array.from({ length: 3 }, () => line.repeat(10_000));
            const { run, kill } = backgroundRun(
                exitError(chunks.join(''), '', -1),
                chunks,
                { late: true },
            );
            const rc = buildE2BRemoteCommands(makeSandbox(run));

            const res = await rc.exec('git show abc');

            expect(kill).toHaveBeenCalledTimes(1);
            expect(res.truncated).toBe(true);
            expect(res.stdout).toBe(line.repeat(20_000).slice(0, -1));
        });

        // E2B 2.46.1: a killed command's stream keeps delivering what the
        // sandbox already produced, and `wait()` settles only on the stream's
        // end. Only `disconnect()` ends the wait early (it then rejects).
        it('drops the stream once stopped instead of waiting for all the output', async () => {
            const line = 'w'.repeat(99) + '\n';
            const chunk = line.repeat(10_000); // 1 MB
            let received = 0;
            let dropped!: (err: Error) => void;
            const kill = jest.fn().mockResolvedValue(true);
            const disconnect = jest.fn(async () =>
                dropped(new Error('Process exited without a result')),
            );
            const run = jest.fn(async (_cmd: string, opts: any) => {
                const handle: any = {
                    kill,
                    disconnect,
                    exitCode: undefined,
                    get stdout() {
                        return chunk.repeat(received);
                    },
                    stderr: '',
                    wait: () =>
                        new Promise((resolve, reject) => {
                            // The rest of a 424 MB answer, still streaming.
                            const timer = setInterval(() => {
                                received++;
                                opts.onStdout?.(chunk);
                                if (received === 400) {
                                    clearInterval(timer);
                                    resolve({
                                        stdout: handle.stdout,
                                        stderr: '',
                                        exitCode: 0,
                                    });
                                }
                            }, 0);
                            dropped = (err) => {
                                clearInterval(timer);
                                reject(err);
                            };
                        }),
                };
                return handle;
            });
            const rc = buildE2BRemoteCommands(makeSandbox(run));

            const res = await rc.exec('git show abc');

            expect(kill).toHaveBeenCalledTimes(1);
            expect(disconnect).toHaveBeenCalledTimes(1);
            // Stopped on the third megabyte, not after all 400.
            expect(received).toBe(3);
            expect(res).toEqual({
                stdout: line.repeat(20_000).slice(0, -1),
                stderr: '',
                exitCode: -1,
                truncated: true,
            });
        });

        it('leaves a small streamed output alone: no kill, no flag, no log', async () => {
            const { run, kill } = backgroundRun(
                { stdout: 'a\nb\n', stderr: '', exitCode: 0 },
                ['a\n', 'b\n'],
                { late: true },
            );
            const warn = jest.fn();
            const rc = buildE2BRemoteCommands(makeSandbox(run), {
                logger: { warn } as any,
            });

            const res = await rc.exec('ls');

            expect(kill).not.toHaveBeenCalled();
            expect(warn).not.toHaveBeenCalled();
            expect(res).toEqual({ stdout: 'a\nb\n', stderr: '', exitCode: 0 });
        });

        it('does not stop an output of exactly the cap', async () => {
            const exact = 'q'.repeat(2_000_000);
            const { run, kill } = backgroundRun(
                { stdout: exact, stderr: '', exitCode: 0 },
                [exact],
            );
            const rc = buildE2BRemoteCommands(makeSandbox(run));

            const res = await rc.exec('cat exact.txt');

            expect(kill).not.toHaveBeenCalled();
            expect(res).toEqual({ stdout: exact, stderr: '', exitCode: 0 });
        });

        it('re-throws a stream error when nothing was stopped', async () => {
            const { run } = backgroundRun(new Error('sandbox gone'), ['x\n']);
            const rc = buildE2BRemoteCommands(makeSandbox(run));

            await expect(rc.exec('ls')).rejects.toThrow('sandbox gone');
        });

        it('logs the program alone, cut at 40 characters and at shell operators', async () => {
            const big = 'w'.repeat(2_000_001);
            const cases: Array<[string, string]> = [
                ['cat;rm -rf / --token=SECRET', 'cat'],
                [`${'p'.repeat(60)} arg`, 'p'.repeat(40)],
                ['  grep|head', 'grep'],
                // An inline assignment carries its value: the program is
                // what runs after it (#2744 QA).
                ['API_TOKEN=abc123 seq 1 3000000', 'seq'],
                ['A=1 B="two words" git log -p', 'git'],
                ['env -i TOKEN=s3cret PATH=/bin cat big.json', 'cat'],
                ['TOKEN=only', ''],
                // A value with an escaped space, or a quote never closed:
                // no part of it is the program.
                ['TOKEN=abc\\ def seq', 'seq'],
                ['TOKEN="abc seq', ''],
                ["TOKEN='abc seq", ''],
            ];
            for (const [command, program] of cases) {
                const { run } = backgroundRun(exitError(big, '', -1), [big]);
                const warn = jest.fn();
                const rc = buildE2BRemoteCommands(makeSandbox(run), {
                    logger: { warn } as any,
                });
                await rc.exec(command);
                expect(warn).toHaveBeenCalledWith({
                    message:
                        '[SANDBOX-EXEC] command stopped after 2000000 output characters',
                    context: undefined,
                    metadata: { program, maxChars: 2_000_000 },
                });
            }
        });

        // QA of #2787: its 24-form matrix, run through the real exec path. The
        // value `abc123` must reach no log line, whatever form carries it;
        // the program is logged where it can be read, nothing where not.
        it.each<[string, string]>([
            ['API_TOKEN=abc123 seq 1 3', 'seq'],
            ['env -i TOKEN=abc123 seq 1 3', 'seq'],
            ['TOKEN="abc123 x" seq 1 3', 'seq'],
            ["TOKEN='abc123 x' seq 1 3", 'seq'],
            ['TOKEN=abc123\\ x seq 1 3', 'seq'],
            ['A=1 B=abc123 seq 1 3', 'seq'],
            ['API_TOKEN+=abc123 seq 1 3', 'seq'],
            ['ARR[0]=abc123 seq 1 3', 'seq'],
            ['TOKEN=$(echo abc123) seq 1 3', 'seq'],
            ['TOKEN=$(echo $(cat k) abc123) seq 1 3', 'seq'],
            ['TOKEN=`echo abc123` seq 1 3', 'seq'],
            ['env -u FOO TOKEN=abc123 seq 1 3', 'seq'],
            ['env -- TOKEN=abc123 seq 1 3', 'seq'],
            ['env -S "TOKEN=abc123 seq 1 3"', ''],
            ['env -C / TOKEN=abc123 seq 1 3', 'seq'],
            ['TOKEN=abc123;seq 1 3', ''],
            ['export API_TOKEN=abc123; seq 1 3', 'export'],
            ['TOKEN=abc123\nseq 1 3', 'seq'],
            ['(API_TOKEN=abc123 seq 1 3)', ''],
            ['TOKEN="abc123 seq 1 3', ''],
            ['time API_TOKEN=abc123 seq 1 3', 'time'],
            ['API_TOKEN=abc123', ''],
            ['declare API_TOKEN=abc123; seq 1 3', 'declare'],
            ['TOKEN=abc123 command seq 1 3', 'command'],
            ['sudo API_TOKEN=abc123 seq 1 3', 'sudo'],
            // Forms this does not parse still log no piece of the value.
            ['ARR[k]+=abc123 seq', 'seq'],
            ['TOKEN=`echo abc123 seq', ''],
            ['TOKEN=$(echo abc123 seq', ''],
            ['TOKEN=${X:-abc123} seq', 'seq'],
            // A space inside `${…}` or `$[…]` is part of the value: bash
            // keeps `${X:-a abc123 }` as one word.
            ['TOKEN=${X:-a abc123 } seq 1 3', 'seq'],
            ['TOKEN=${X:-${Y:-a abc123 }} seq', 'seq'],
            ['TOKEN=${X:-${Y:-${Z:-a abc123 }}} seq', ''],
            ['TOKEN=${X:-a abc123 seq', ''],
            ['TOKEN=$[a abc123 ] seq', ''],
            // #2805 review: a quoted string inside `"$(…)"`, `` "`…`" `` or
            // `${…}`, and a `$'…'` with an escaped quote, are one word too.
            ['TOKEN="$(echo "a abc123 b")" seq', 'seq'],
            ['TOKEN="`echo "a abc123 b"`" seq', 'seq'],
            ['TOKEN=${X:-"a } abc123 b"} seq', 'seq'],
            ["TOKEN=$'x\\' abc123 ' seq", 'seq'],
            ['/usr/bin/git log', '/usr/bin/git'],
            ['./scripts/run.sh --fast', './scripts/run.sh'],
        ])('logs no value of %j (program %j)', async (command, program) => {
            const big = 'w'.repeat(2_000_001);
            const { run } = backgroundRun(exitError(big, '', -1), [big]);
            const warn = jest.fn();
            const rc = buildE2BRemoteCommands(makeSandbox(run), {
                logger: { warn } as any,
            });
            await rc.exec(command);
            expect(JSON.stringify(warn.mock.calls)).not.toContain('abc123');
            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    metadata: { program, maxChars: 2_000_000 },
                }),
            );
        });

        it('keeps a head that starts with a newline and has no other', async () => {
            const text = '\n' + 'a'.repeat(2_000_005);
            const { run } = backgroundRun(exitError(text, '', -1), [text]);
            const rc = buildE2BRemoteCommands(makeSandbox(run));

            const res = await rc.exec('cat odd.txt');

            expect(res.stdout).toBe('\n' + 'a'.repeat(1_999_999));
        });

        it('counts stderr toward the cap', async () => {
            const line = 'e'.repeat(99) + '\n';
            const chunks = Array.from({ length: 3 }, () => ({
                stderr: line.repeat(10_000),
            }));
            const { run, kill } = backgroundRun(
                exitError('', chunks.map((c) => c.stderr).join(''), -1),
                chunks,
            );
            const rc = buildE2BRemoteCommands(makeSandbox(run));

            const res = await rc.exec('find / -name x');

            expect(kill).toHaveBeenCalledTimes(1);
            expect(res).toEqual({
                stdout: '',
                stderr: line.repeat(20_000).slice(0, -1),
                exitCode: -1,
                truncated: true,
            });
        });

        it('keeps what a stopped command printed when its stream errors', async () => {
            const chunks = Array.from({ length: 3 }, () =>
                'y\n'.repeat(600_000),
            );
            const { run } = backgroundRun(new Error('stream closed'), chunks);
            const rc = buildE2BRemoteCommands(makeSandbox(run));

            const res = await rc.exec('cat big.json');

            expect(res).toEqual({
                stdout: 'y\n'.repeat(1_000_000).slice(0, -1),
                stderr: '',
                exitCode: -1,
                truncated: true,
            });
        });

        it('does not split an emoji when the cut has no newline to stop at', async () => {
            // 1,999,999 ASCII characters, then an emoji across the cap.
            const chunks = ['a'.repeat(1_999_999) + '😀' + 'b'.repeat(10)];
            const { run } = backgroundRun(exitError(chunks[0], '', -1), chunks);
            const rc = buildE2BRemoteCommands(makeSandbox(run));

            const res = await rc.exec('cat one-line.txt');

            expect(res.stdout).toBe('a'.repeat(1_999_999));
        });
    });
});

// ---------------------------------------------------------------------------
// buildRemoteCommands (private, delegates to buildE2BRemoteCommands)
// ---------------------------------------------------------------------------
describe('E2BSandboxService.buildRemoteCommands', () => {
    it('returns a RemoteCommands object wired to the given sandbox', async () => {
        const service = new E2BSandboxService({} as any);
        const run = jest
            .fn()
            .mockResolvedValue({ stdout: 'body', stderr: '', exitCode: 0 });
        const sandbox = { commands: { run } } as any;

        const rc = (service as any).buildRemoteCommands(sandbox);
        expect(typeof rc.grep).toBe('function');
        expect(typeof rc.read).toBe('function');
        expect(typeof rc.listDir).toBe('function');
        expect(typeof rc.exec).toBe('function');

        // Prove the delegate actually drives THIS sandbox and resolves paths
        // against REPO_DIR, not the sandbox CWD.
        await rc.read('src/a.ts', 0, 0);
        expect(run).toHaveBeenCalledWith(
            readWithinRootCommand(`${REPO_DIR}/src/a.ts`, REPO_DIR, 0, 0),
            {
                timeoutMs: 10_000,
            },
        );
    });
});

// ---------------------------------------------------------------------------
// E2BSandboxService.getPrRefspec (private, exercised via the instance so the
// delegation to the standalone resolvePrRefspec is proven, not assumed)
// ---------------------------------------------------------------------------
describe('E2BSandboxService.getPrRefspec', () => {
    const service = new E2BSandboxService({} as any);
    const refspec = (
        platform: PlatformType,
        prNumber: number,
        cloneUrl: string,
        branch: string,
    ) =>
        (service as any).getPrRefspec(
            platform,
            prNumber,
            cloneUrl,
            branch,
        ) as string;

    it('GitHub: refs/pull/<n>/head', () => {
        expect(
            refspec(PlatformType.GITHUB, 42, 'https://github.com/a/b', 'main'),
        ).toBe('refs/pull/42/head');
    });

    it('GitLab: refs/merge-requests/<n>/head', () => {
        expect(
            refspec(PlatformType.GITLAB, 7, 'https://gitlab.com/a/b', 'main'),
        ).toBe('refs/merge-requests/7/head');
    });

    it('Bitbucket Cloud: falls back to refs/heads/<branch> (no PR refspec on cloud)', () => {
        expect(
            refspec(
                PlatformType.BITBUCKET,
                3,
                'https://bitbucket.org/a/b',
                'feat/x',
            ),
        ).toBe('refs/heads/feat/x');
    });

    it('Bitbucket Server (self-hosted, non-bitbucket.org host): refs/pull-requests/<n>/from', () => {
        expect(
            refspec(
                PlatformType.BITBUCKET,
                3,
                'https://bitbucket.internal.corp/a/b',
                'feat/x',
            ),
        ).toBe('refs/pull-requests/3/from');
    });

    it('Azure Repos: refs/pull/<n>/merge', () => {
        expect(
            refspec(
                PlatformType.AZURE_REPOS,
                5,
                'https://dev.azure.com/a/b',
                'main',
            ),
        ).toBe('refs/pull/5/merge');
    });

    it('falls back to refs/pull/<n>/head for any unlisted platform', () => {
        expect(
            refspec(
                PlatformType.FORGEJO,
                9,
                'https://forgejo.example/a/b',
                'main',
            ),
        ).toBe('refs/pull/9/head');
    });
});

// ---------------------------------------------------------------------------
// syncE2BSandboxRepo — the reconnect-path fix (#1313 e2e validation):
// bring a REUSED sandbox's checkout up to date with the current commit.
// ---------------------------------------------------------------------------
describe('E2B repository provisioning', () => {
    const service = new E2BSandboxService({ get: () => undefined } as never);
    const params: CreateSandboxParams = {
        cloneUrl: 'https://github.com/org/repo',
        authToken: 'fixture-token',
        branch: 'topic',
        baseBranch: 'main',
        platform: PlatformType.GITHUB,
    };
    it('passes the scoped Git header through the environment for initial and base fetches', async () => {
        const run = jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        const sdk = { commands: { run } } as never;
        await service['cloneRepository'](sdk, params);
        await expect(service['fetchBaseBranch'](sdk, params)).resolves.toBe(
            'main',
        );
        const fetches = run.mock.calls.filter(([cmd]) =>
            cmd.includes('git fetch'),
        );
        expect(fetches).toHaveLength(2);
        for (const [command, opts] of fetches) {
            expect(command).not.toMatch(
                /GIT_AUTH_HEADER|GIT_CONFIG_VALUE|extraHeader|fixture-token|Authorization:/i,
            );
            expect(opts.envs).toEqual({
                GIT_CONFIG_COUNT: '2',
                GIT_CONFIG_KEY_1: 'core.hooksPath',
                GIT_CONFIG_VALUE_1: '/dev/null',
                GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
                GIT_CONFIG_VALUE_0:
                    'Authorization: Basic ' +
                    Buffer.from('x-access-token:fixture-token').toString(
                        'base64',
                    ),
            });
        }
    });
    it.each(['returned', 'thrown'])(
        'checks out again in the format a remote names when git refuses its object format (%s)',
        async (mode) => {
            const refusal = {
                stdout: '',
                stderr: 'fatal: mismatched algorithms: client sha1; server sha256',
                exitCode: 128,
                error: '',
            };
            const ok = { stdout: '', stderr: '', exitCode: 0 };
            const run = jest.fn();
            if (mode === 'returned') run.mockResolvedValueOnce(refusal);
            else run.mockRejectedValueOnce(new CommandExitError(refusal));
            run.mockResolvedValue(ok);
            await service['cloneRepository'](
                { commands: { run } } as never,
                params,
            );
            const clones = run.mock.calls.filter(([cmd]) =>
                cmd.includes('git init'),
            );
            expect(clones).toHaveLength(2);
            expect(clones[0][0]).not.toMatch(/object-format|rm -rf/);
            expect(clones[1][0]).toMatch(
                /^rm -rf \S+ && git init --object-format=sha256 \S+ && /,
            );
            for (const [cmd] of clones)
                expect(cmd).toContain('LC_ALL=C git fetch');
        },
    );
    it('starts in SHA-256 for a 64-digit commit id, with no restart', async () => {
        const run = jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        await service['cloneRepository']({ commands: { run } } as never, {
            ...params,
            checkoutSha: 'a'.repeat(64),
        });
        const inits = run.mock.calls.filter(([cmd]) =>
            cmd.includes('git init'),
        );
        expect(inits).toHaveLength(1);
        expect(inits[0][0]).toMatch(/^git init --object-format=sha256 \S+ && /);
        expect(inits[0][0]).not.toContain('rm -rf');
    });
    it('starts over for the protocol v0 refusal that names no format', async () => {
        const run = jest
            .fn()
            .mockRejectedValueOnce(
                new CommandExitError({
                    stdout: '',
                    stderr: "fatal: Server does not support this repository's object format",
                    exitCode: 128,
                    error: '',
                }),
            )
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        await service['cloneRepository'](
            { commands: { run } } as never,
            params,
        );
        const inits = run.mock.calls.filter(([cmd]) =>
            cmd.includes('git init'),
        );
        expect(inits).toHaveLength(2);
        expect(inits[1][0]).toMatch(
            /^rm -rf \S+ && git init --object-format=sha256 /,
        );
    });
    it('starts over once, not twice, when the second attempt is refused too', async () => {
        const refusal = {
            stdout: '',
            stderr: 'fatal: mismatched algorithms: client sha1; server sha256',
            exitCode: 128,
            error: '',
        };
        const run = jest
            .fn()
            .mockRejectedValueOnce(new CommandExitError(refusal))
            .mockResolvedValue(refusal);
        await service['cloneRepository'](
            { commands: { run } } as never,
            params,
        ).catch(() => undefined);
        expect(
            run.mock.calls.filter(([cmd]) => cmd.includes('git init')),
        ).toHaveLength(2);
    });
    it('does not check out again when the failure is not about the object format', async () => {
        const run = jest.fn().mockRejectedValue(
            new CommandExitError({
                stdout: '',
                stderr: 'fatal: Authentication failed',
                exitCode: 128,
                error: '',
            }),
        );
        await expect(
            service['cloneRepository']({ commands: { run } } as never, params),
        ).rejects.toBeDefined();
        expect(run).toHaveBeenCalledTimes(1);
    });
    it.each(['returned', 'thrown'])(
        'keeps %s clone exit status retryable for graph jobs',
        async (mode) => {
            const setup = jest
                .mocked(sandboxContract.sandboxSetupDetails)
                .mockClear();
            const result = {
                stdout: '',
                stderr: 'fetch disconnected',
                exitCode: 128,
                error: '',
            };
            const run = jest.fn();
            if (mode === 'returned') run.mockResolvedValue(result);
            else run.mockRejectedValue(new CommandExitError(result));
            const error = await service['cloneRepository'](
                { commands: { run } } as never,
                params,
            ).catch((e) => e);
            expect(setup.mock.calls).toEqual([['git-fetch', 128]]);

            expect(error.sandboxSetup).toEqual({
                operation: 'git-fetch',
                exitCode: 128,
            });
            expect(classifyGraphJobError(error)).toBe(
                ErrorClassification.RETRYABLE,
            );
        },
    );
});

describe('syncE2BSandboxRepo', () => {
    const makeSandbox = (run: jest.Mock) => ({ commands: { run } }) as any;
    const baseParams: CreateSandboxParams = {
        cloneUrl: 'https://github.com/kodustech/kodus-ai',
        authToken: 'tok123',
        branch: 'feature/x',
        baseBranch: 'main',
        prNumber: 44,
        platform: PlatformType.GITHUB,
    };

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('fetches the PR refspec and force-checks-out FETCH_HEAD, with the auth header', async () => {
        const run = jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        await syncE2BSandboxRepo(makeSandbox(run), baseParams);

        // The sync itself is ONE command. More follow it — the `.gitmodules`
        // probe that decides whether any submodule has to be repopulated for
        // this round (#1939) — so assert the sync command itself rather than
        // the total number of commands.
        expect(run.mock.calls[0][0]).toContain('git checkout -f FETCH_HEAD');
        const [command, opts] = run.mock.calls[0];
        expect(command).toBe(
            `cd ${REPO_DIR} && git fetch --depth=1 -- 'https://github.com/kodustech/kodus-ai' 'refs/pull/44/head' && git checkout -f FETCH_HEAD && git clean -fd`,
        );
        expect(
            execFileSync('git', ['config', '--get', 'core.hooksPath'], {
                encoding: 'utf8',
                env: {
                    PATH: process.env.PATH,
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    ...opts.envs,
                },
            }).trim(),
        ).toBe('/dev/null');
        expect(opts.envs).toEqual({
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
            GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from('x-access-token:tok123').toString('base64')}`,
            GIT_CONFIG_KEY_1: 'core.hooksPath',
            GIT_CONFIG_VALUE_1: '/dev/null',
        });
    });

    // QA #2626: a graph retry that reconnected to its own checkout found
    // the parent gone and discarded the sandbox.
    it('keeps the parent of a graph incremental checkout it syncs', async () => {
        const git = new ShallowGitCheckouts();
        try {
            const parent = git.commit('a');
            git.commit('b');
            const repo = git.clone(2);
            const run = jest.fn(async (command: string) => ({
                stdout: execFileSync(
                    'sh',
                    ['-c', command.replace(`cd ${REPO_DIR}`, `cd ${repo}`)],
                    { encoding: 'utf8' },
                ),
                stderr: '',
                exitCode: 0,
            }));

            await syncE2BSandboxRepo(makeSandbox(run), {
                ...baseParams,
                cloneUrl: `file://${git.remote}`,
                authToken: '',
                branch: 'main',
                prNumber: undefined,
                includeParentCommit: true,
            });

            expect(run.mock.calls[0][0]).toBe(
                `cd ${REPO_DIR} && git fetch --depth=2 -- 'file://${git.remote}' 'refs/heads/main' && git checkout -f FETCH_HEAD && git clean -fd`,
            );
            expect(() =>
                git.git(repo, 'merge-base', '--is-ancestor', parent, 'HEAD'),
            ).not.toThrow();
        } finally {
            git.remove();
        }
    });

    it('gives the reuse sync 5 min, not the 2-min create fetch budget', async () => {
        // A sync that times out is swallowed and the review runs on the stale
        // checkout (#1313), so it keeps a longer budget than the create path.
        const run = jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        await syncE2BSandboxRepo(makeSandbox(run), baseParams);

        expect(run.mock.calls[0][1].timeoutMs).toBe(300_000);
    });

    it('omits the auth header entirely for an anonymous (public repo) sync', async () => {
        const run = jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        await syncE2BSandboxRepo(makeSandbox(run), {
            ...baseParams,
            authToken: '',
        });

        const [command, opts] = run.mock.calls[0];
        expect(command).toBe(
            `cd ${REPO_DIR} && git fetch --depth=1 -- 'https://github.com/kodustech/kodus-ai' 'refs/pull/44/head' && git checkout -f FETCH_HEAD && git clean -fd`,
        );
        expect(opts.envs).toBeUndefined();
    });

    it('falls back to refs/heads/<branch> when there is no prNumber (branch-based review)', async () => {
        const run = jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        await syncE2BSandboxRepo(makeSandbox(run), {
            ...baseParams,
            prNumber: undefined,
        });

        const [command] = run.mock.calls[0];
        expect(command).toContain(`'refs/heads/feature/x'`);
    });

    it('is non-fatal on a failed fetch — logs a warning instead of throwing, leaving the stale checkout in place', async () => {
        // sandbox.commands.run THROWS CommandExitError on a non-zero exit
        // (it never resolves with one) — mocking a resolve here would
        // exercise dead code and hide the very bug this normalizes.
        const run = jest.fn().mockRejectedValue(
            new CommandExitError({
                stdout: '',
                stderr: 'fatal: could not read from remote',
                exitCode: 128,
                error: '',
            } as any),
        );
        const warn = jest.fn();

        await expect(
            syncE2BSandboxRepo(makeSandbox(run), baseParams, {
                logger: { warn, log: jest.fn() } as any,
            }),
        ).resolves.toBeUndefined();

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0].message).toContain('git sync failed');
    });

    it('is non-fatal on a non-CommandExitError rejection too (e.g. a timeout)', async () => {
        const run = jest.fn().mockRejectedValue(new Error('sandbox timed out'));
        const warn = jest.fn();

        await expect(
            syncE2BSandboxRepo(makeSandbox(run), baseParams, {
                logger: { warn, log: jest.fn() } as any,
            }),
        ).resolves.toBeUndefined();

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0].metadata.stderr).toBe('sandbox timed out');
    });

    it('prefers checkoutSha over prNumber/branch (CLI merge-base sync)', async () => {
        const run = jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        await syncE2BSandboxRepo(makeSandbox(run), {
            ...baseParams,
            checkoutSha: 'abc123deadbeef',
        });

        const [command] = run.mock.calls[0];
        expect(command).toContain(`'abc123deadbeef'`);
        expect(command).not.toContain('refs/pull');
    });

    it('logs success (not warn) when the sync succeeds', async () => {
        const run = jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        const warn = jest.fn();
        const log = jest.fn();

        await syncE2BSandboxRepo(makeSandbox(run), baseParams, {
            logger: { warn, log } as any,
        });

        expect(warn).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls[0][0].message).toContain('synced reused sandbox');
    });
});

// ---------------------------------------------------------------------------
// syncE2BSandboxRepo — round N must repopulate submodules too (#1939).
// `git clean -fd` does not descend into submodule directories, so a reused
// sandbox otherwise keeps round 1's submodule contents (or none) while the
// diff describes round N — the stale-checkout bug (#1313) in another costume.
// ---------------------------------------------------------------------------
describe('syncE2BSandboxRepo — submodules on the reconnect path', () => {
    const GITMODULES =
        '[submodule "commons-mod"]\n\tpath = packages/commons\n\turl = https://github.com/kodustech/commons.git\n';
    /** What `git config -f .gitmodules --get-regexp` prints for it. */
    const DECLARED =
        'submodule.commons-mod.path packages/commons\n' +
        'submodule.commons-mod.url https://github.com/kodustech/commons.git\n';
    /** What `git config --get-regexp` prints after `submodule init`. */
    const RESOLVED =
        'submodule.commons-mod.url https://github.com/kodustech/commons.git\n';

    const params: CreateSandboxParams = {
        cloneUrl: 'https://github.com/kodustech/kodus-ai',
        authToken: 'tok123',
        branch: 'feature/x',
        // Round N reuses the sandbox, so the base ref is whatever the
        // previous round fetched; without one nothing is fetched.
        baseBranch: 'main',
        prNumber: 44,
        platform: PlatformType.GITHUB,
    };

    const runFor = (gitmodules: string | null) =>
        jest.fn(async (cmd: string) => {
            if (cmd.includes('cat ') && cmd.includes('.gitmodules')) {
                if (gitmodules === null) throw new Error('No such file');
                return { stdout: gitmodules, stderr: '', exitCode: 0 };
            }
            if (cmd.includes("'rev-parse'")) {
                // Only `refs/remotes/origin/<base>` exists in a reused
                // sandbox, so the probe must ask for `origin/main` — asking
                // for `main` finds nothing and silently stops repopulating
                // submodules on every reconnect round.
                if (!cmd.includes("'origin/main^{commit}'")) {
                    throw new Error(`unexpected ref probe: ${cmd}`);
                }
                return { stdout: 'abc123', stderr: '', exitCode: 0 };
            }
            if (cmd.includes("'--get-regexp'")) {
                // The base declares the same thing — the merged case, which
                // is the only one that fetches.
                if (cmd.includes("'--blob'")) {
                    // Same reason: the blob is read off the base REF.
                    expect(cmd).toContain("'origin/main:.gitmodules'");
                }
                const declared =
                    cmd.includes("'-f' '.gitmodules'") ||
                    cmd.includes("'--blob'");
                return {
                    stdout: declared ? DECLARED : RESOLVED,
                    stderr: '',
                    exitCode: 0,
                };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        });

    it('repopulates the submodule after syncing to the new commit', async () => {
        const run = runFor(GITMODULES);
        await syncE2BSandboxRepo({ commands: { run } } as any, params);
        const update = run.mock.calls
            .map(([cmd]) => cmd as string)
            .filter((cmd) => cmd.includes("'submodule' 'update'"));
        expect(update).toHaveLength(1);
        expect(update[0]).toContain("'packages/commons'");
    });

    it('runs the submodule step AFTER the checkout, never before', async () => {
        const run = runFor(GITMODULES);
        await syncE2BSandboxRepo({ commands: { run } } as any, params);
        const cmds = run.mock.calls.map(([cmd]) => cmd as string);
        const checkoutAt = cmds.findIndex((c) =>
            c.includes('git checkout -f FETCH_HEAD'),
        );
        const updateAt = cmds.findIndex((c) =>
            c.includes("'submodule' 'update'"),
        );
        expect(checkoutAt).toBeGreaterThanOrEqual(0);
        expect(updateAt).toBeGreaterThan(checkoutAt);
    });

    it('reads the base declaration off origin/<base>, not <base>', async () => {
        const run = runFor(GITMODULES);
        await syncE2BSandboxRepo({ commands: { run } } as any, params);
        const cmds = run.mock.calls.map(([cmd]) => cmd as string);
        expect(cmds.some((c) => c.includes("'origin/main^{commit}'"))).toBe(
            true,
        );
        expect(cmds.some((c) => c.includes("'origin/main:.gitmodules'"))).toBe(
            true,
        );
    });

    it('repopulates NOTHING when the base ref is not in the reused sandbox', async () => {
        // A sandbox from an earlier round may not carry the base ref. Failing
        // open here would fetch whatever the pull request declares.
        const run = jest.fn(async (cmd: string) => {
            if (cmd.includes('cat ') && cmd.includes('.gitmodules')) {
                return { stdout: GITMODULES, stderr: '', exitCode: 0 };
            }
            if (cmd.includes("'rev-parse'"))
                throw new Error('unknown revision');
            if (cmd.includes("'--blob'")) {
                // git fails the blob read when the ref is absent, and the
                // probe above already refused — this rejects so the fixture
                // cannot quietly hand back a declaration that does not exist.
                // `CommandExitError`, not a bare Error: that is what
                // `sandbox.commands.run` throws for a non-zero git exit, and
                // a bare one carries no stdout/stderr/exitCode to normalize.
                throw new CommandExitError({
                    stdout: '',
                    stderr: "fatal: invalid object name 'origin/main'",
                    exitCode: 128,
                    error: '',
                } as any);
            }
            if (cmd.includes("'--get-regexp'")) {
                return {
                    stdout: cmd.includes("'-f' '.gitmodules'")
                        ? DECLARED
                        : RESOLVED,
                    stderr: '',
                    exitCode: 0,
                };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        });
        await syncE2BSandboxRepo({ commands: { run } } as any, params, {
            logger: { warn: jest.fn(), log: jest.fn() } as any,
        });
        expect(
            run.mock.calls.filter(([cmd]) =>
                (cmd as string).includes("'submodule' 'update'"),
            ),
        ).toHaveLength(0);
    });

    it('does nothing extra for a repository with no .gitmodules', async () => {
        const run = runFor(null);
        await syncE2BSandboxRepo({ commands: { run } } as any, params);
        expect(
            run.mock.calls.filter(([cmd]) =>
                (cmd as string).includes("'submodule'"),
            ),
        ).toHaveLength(0);
    });

    it('a failed sync skips the submodule step — nothing to repopulate', async () => {
        // The sync must REJECT, not resolve with a non-zero exit code:
        // `sandbox.commands.run` throws `CommandExitError` and never resolves
        // one (see 'is non-fatal on a failed fetch' above). And `.gitmodules`
        // has to be answered, or the assertion below holds for the wrong
        // reason — with no submodule declared there is nothing to fetch and
        // the test stays green even if the guard is deleted.
        const run = jest.fn(async (cmd: string) => {
            if (cmd.includes('git checkout -f FETCH_HEAD')) {
                throw new CommandExitError({
                    stdout: '',
                    stderr: 'boom',
                    exitCode: 1,
                    error: '',
                } as any);
            }
            if (cmd.includes('cat ') && cmd.includes('.gitmodules')) {
                return { stdout: GITMODULES, stderr: '', exitCode: 0 };
            }
            if (cmd.includes("'--get-regexp'")) {
                const declared = cmd.includes("'-f' '.gitmodules'");
                return {
                    stdout: declared ? DECLARED : RESOLVED,
                    stderr: '',
                    exitCode: 0,
                };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        });
        await syncE2BSandboxRepo({ commands: { run } } as any, params, {
            logger: { warn: jest.fn(), log: jest.fn() } as any,
        });
        expect(
            run.mock.calls.filter(([cmd]) =>
                (cmd as string).includes("'submodule'"),
            ),
        ).toHaveLength(0);
    });
});

// ---------------------------------------------------------------------------
// createSandbox deployment tag — the orphan sweep lists only sandboxes that
// carry this deployment's tag, so a missing tag means a leak nobody reaps.
// ---------------------------------------------------------------------------
describe('E2BSandboxService.createSandbox deployment tag', () => {
    it.each([
        ['production', 'production'],
        [undefined, 'unknown'],
    ])('API_NODE_ENV=%s tags metadata.deployment=%s', async (env, tag) => {
        const create = jest.fn().mockResolvedValue({ sandboxId: 'sbx' });
        (Sandbox as any).create = create;
        const service = new E2BSandboxService({
            get: (key: string) => (key === 'API_NODE_ENV' ? env : undefined),
        } as any);

        await (service as any).createSandbox('key', { stage: 'review' });

        expect(create.mock.calls[0][0].metadata).toEqual({
            stage: 'review',
            deployment: tag,
        });
    });
});

// ---------------------------------------------------------------------------
// Review user lockdown and the root channel
// ---------------------------------------------------------------------------
describe('E2B review user lockdown', () => {
    const { PRIVILEGES_DROPPED_MARKER } = jest.requireActual(
        './review-user-privileges',
    );
    const isLockdown = (cmd: string) => cmd.includes('gpasswd');

    const fakeSandbox = (lockdownStdout: string, lockdownExit = 0) => {
        const run = jest.fn(async (cmd: string, _opts?: any) => {
            if (isLockdown(cmd)) {
                if (lockdownExit !== 0) {
                    throw new CommandExitError({
                        stdout: '',
                        stderr: 'review user can still use sudo',
                        exitCode: lockdownExit,
                    });
                }
                return { stdout: lockdownStdout, stderr: '', exitCode: 0 };
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        });
        return {
            sandboxId: 'sbx-1',
            commands: { run },
            kill: jest.fn(),
            files: { read: jest.fn(), write: jest.fn() },
        };
    };

    const createWith = async (
        sbx: ReturnType<typeof fakeSandbox>,
        includeParentCommit = false,
    ) => {
        (Sandbox as any).create = jest.fn().mockResolvedValue(sbx);
        const config = {
            get: (key: string) =>
                ({
                    API_E2B_KEY: 'key',
                    API_E2B_TEMPLATE_ID: 'tpl',
                    API_NODE_ENV: 'test',
                })[key],
        };
        const service = new E2BSandboxService(config as any);
        return service.createSandboxWithRepo({
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'tok',
            branch: 'feature',
            prNumber: 1,
            includeParentCommit,
            platform: PlatformType.GITHUB,
        });
    };

    it('fetches the parent only when the graph checkout requests it', async () => {
        for (const includeParent of [false, true]) {
            const sbx = fakeSandbox(`${PRIVILEGES_DROPPED_MARKER}\n`);
            await createWith(sbx, includeParent);
            const clone = sbx.commands.run.mock.calls.find(([cmd]) =>
                cmd.includes('git init'),
            )[0];
            expect(clone.match(/fetch --depth=(\d+)/)?.[1]).toBe(
                includeParent ? '2' : '1',
            );
        }
    });

    it('locks the review user down as root before the repository arrives', async () => {
        const sbx = fakeSandbox(`${PRIVILEGES_DROPPED_MARKER}\n`);
        const instance = await createWith(sbx);
        const calls = sbx.commands.run.mock.calls;
        const lockdown = calls.findIndex(([cmd]) => isLockdown(cmd));
        const clone = calls.findIndex(([cmd]) => cmd.includes('git init'));
        expect(lockdown).toBeGreaterThanOrEqual(0);
        expect(lockdown).toBeLessThan(clone);
        expect(calls[lockdown][1]).toEqual(
            expect.objectContaining({ user: 'root' }),
        );
        // Nothing else of the review runs as root.
        expect(calls.filter(([, opts]) => opts?.user === 'root')).toHaveLength(
            1,
        );
        expect(instance.privilegesDropped).toBe(true);
        expect((Sandbox as any).create).toHaveBeenCalledWith(
            'tpl',
            expect.objectContaining({ secure: true }),
        );
    });

    it('keeps the proxy password out of every command line', async () => {
        const sbx = fakeSandbox(`${PRIVILEGES_DROPPED_MARKER}\n`);
        (Sandbox as any).create = jest.fn().mockResolvedValue(sbx);
        const config = {
            get: (key: string) =>
                ({
                    API_E2B_KEY: 'key',
                    API_E2B_TEMPLATE_ID: 'tpl',
                    API_NODE_ENV: 'test',
                    E2B_PROXY_HOST: '192.0.2.1',
                    E2B_PROXY_PASSWORD: 'FAKE_PROXY_PASSWORD',
                })[key],
        };
        await new E2BSandboxService(config as any).createSandboxWithRepo({
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'tok',
            branch: 'feature',
            prNumber: 1,
            platform: PlatformType.GITHUB,
        });
        const calls = sbx.commands.run.mock.calls;
        for (const [cmd] of calls) {
            expect(cmd).not.toContain('FAKE_PROXY_PASSWORD');
            expect(cmd).not.toMatch(/ -k /);
        }
        const proxy = calls.find(([cmd]) => cmd.includes('ss-local'));
        expect(proxy[0]).toContain('ss-local -c /etc/kodus/ss-local.json ');
        expect(proxy[0]).toContain('umask 077');
        expect(proxy[0]).toContain(' -f /run/ss-local.pid');
        expect(proxy[1]).toEqual(
            expect.objectContaining({
                user: 'root',
                envs: {
                    SS_CONFIG: JSON.stringify({
                        password: 'FAKE_PROXY_PASSWORD',
                    }),
                },
            }),
        );
    });

    it('marks the sandbox as not locked down when the check fails, without failing it', async () => {
        const sbx = fakeSandbox('', 5);
        const instance = await createWith(sbx);
        expect(instance.privilegesDropped).toBe(false);
        expect(sbx.kill).not.toHaveBeenCalled();
    });

    it('does not trust a lockdown run that exits 0 without the marker', async () => {
        const instance = await createWith(fakeSandbox('done\n'));
        expect(instance.privilegesDropped).toBe(false);
    });

    it('passes cancellation to the E2B SDK for a running graph command', async () => {
        const sbx = fakeSandbox(`${PRIVILEGES_DROPPED_MARKER}\n`);
        const instance = await createWith(sbx);
        const controller = new AbortController();
        sbx.commands.run.mockClear();
        await instance.run('kodus-graph --version', {
            signal: controller.signal,
        });
        expect(sbx.commands.run).toHaveBeenCalledWith(
            'kodus-graph --version',
            expect.objectContaining({ signal: controller.signal }),
        );
    });

    it('runs an asRoot command as root, and others as the review user', async () => {
        const sbx = fakeSandbox(`${PRIVILEGES_DROPPED_MARKER}\n`);
        const instance = await createWith(sbx);
        sbx.commands.run.mockClear();
        await instance.run('id', { asRoot: true });
        await instance.run('id');
        expect(sbx.commands.run.mock.calls[0][1]).toEqual(
            expect.objectContaining({ user: 'root' }),
        );
        expect(sbx.commands.run.mock.calls[1][1]?.user).toBeUndefined();
    });
});

describe('E2BSandboxService.installDependencies', () => {
    it('installs as root with the 5 min budget a cold apt-get needs', async () => {
        const service = Object.create(E2BSandboxService.prototype);
        service.logger = { log: jest.fn() };
        const run = jest.fn().mockResolvedValue({ exitCode: 0, stderr: '' });

        await service.installDependencies({ commands: { run } });

        expect(run).toHaveBeenCalledWith(
            expect.stringContaining('apt-get install'),
            { timeoutMs: 300_000, user: 'root' },
        );
    });
});

// ---------------------------------------------------------------------------
// Egress route: direct for teams whose Git host does not need our fixed IP
// ---------------------------------------------------------------------------
describe('E2BSandboxService egress route', () => {
    const { PRIVILEGES_DROPPED_MARKER } = jest.requireActual(
        './review-user-privileges',
    );
    const ORG = '11111111-1111-4111-8111-111111111111';
    const TEAM = '22222222-2222-4222-8222-222222222222';
    const IP_BLOCK =
        "remote: the `acme` organization has an IP allow list enabled, and your IP address is not permitted to access this resource.\nfatal: unable to access 'https://github.com/acme/api.git/': The requested URL returned error: 403";

    const exitError = (stderr: string, exitCode = 128) =>
        new (CommandExitError as any)({ stdout: '', stderr, exitCode });

    /**
     * A sandbox whose network starts on the egress proxy, as the template
     * boots it. `onProxy` follows the iptables commands the service runs.
     */
    const fakeSandbox = (opts: {
        directClone?:
            'ok' | 'refused' | 'bad-credentials' | 'no-repo-permission' | 'dns';
        proxyClone?: 'ok' | 'fails';
        reachable?: boolean;
        reachCheck?: 'sandbox-error';
        cannotLeaveProxy?: boolean;
    }) => {
        const log: { cmd: string; user?: string; onProxy: boolean }[] = [];
        let onProxy = true;
        const run = jest.fn(async (cmd: string, o?: { user?: string }) => {
            log.push({ cmd, user: o?.user, onProxy });
            if (cmd.includes('gpasswd')) {
                return {
                    stdout: `${PRIVILEGES_DROPPED_MARKER}\n`,
                    stderr: '',
                    exitCode: 0,
                };
            }
            if (cmd.includes('iptables -t nat -I OUTPUT 1')) {
                if (opts.cannotLeaveProxy) throw exitError('denied', 1);
                onProxy = false;
            } else if (cmd.includes('iptables -t nat -A OUTPUT')) {
                onProxy = true;
            } else if (cmd.includes('/dev/tcp/')) {
                if (opts.reachCheck === 'sandbox-error') {
                    throw new Error('sandbox API unavailable');
                }
                if (opts.reachable === false) throw exitError('', 124);
            } else if (cmd.includes('git init')) {
                const outcome = onProxy
                    ? (opts.proxyClone ?? 'ok')
                    : (opts.directClone ?? 'ok');
                if (outcome === 'bad-credentials') {
                    throw exitError(
                        "fatal: Authentication failed for 'https://github.com/acme/api.git/'",
                    );
                }
                if (outcome === 'no-repo-permission') {
                    throw exitError(
                        "remote: Write access to repository not granted.\nfatal: unable to access 'https://github.com/acme/api.git/': The requested URL returned error: 403",
                    );
                }
                if (outcome === 'dns') {
                    throw exitError(
                        "fatal: unable to access 'https://github.com/acme/api.git/': Could not resolve host: github.com",
                    );
                }
                if (outcome !== 'ok') throw exitError(IP_BLOCK);
            }
            return { stdout: '', stderr: '', exitCode: 0 };
        });
        const sbx = {
            sandboxId: 'sbx-1',
            commands: { run },
            kill: jest.fn(),
            files: { read: jest.fn(), write: jest.fn() },
        };
        return { sbx, log };
    };

    type Fallback = 'allowed' | 'plan' | 'turned_off' | 'throws';
    const policy = (
        route: 'direct' | 'fixed_ip',
        fallback: Fallback,
        why = route === 'direct' ? 'not_marked' : 'marked',
    ) => ({
        route: jest.fn().mockResolvedValue(route),
        decide:
            why === 'throws'
                ? jest.fn().mockRejectedValue(new Error('pg down'))
                : jest.fn().mockResolvedValue({ route, why }),
        fixedIpAllowed: jest.fn().mockResolvedValue(fallback !== 'plan'),
        fixedIpFallback:
            fallback === 'throws'
                ? jest.fn().mockRejectedValue(new Error('billing down'))
                : jest.fn().mockResolvedValue(fallback),
        markFixedIpRequired: jest.fn().mockResolvedValue(undefined),
        getFixedIpSetting: jest.fn(),
        setFixedIp: jest.fn(),
    });

    const create = async (opts: {
        route: 'direct' | 'fixed_ip';
        sandbox?: Parameters<typeof fakeSandbox>[0];
        template?: boolean;
        scoped?: boolean;
        gitProxyMisconfigured?: boolean;
        /** The organization's plan includes the fixed IP (default: yes). */
        paidPlan?: boolean;
        /** What the policy answers after a failed direct clone. */
        fallback?: Fallback;
        /** Why the policy picked the route (default follows the route);
         * `throws` makes the decision itself fail. */
        why?: string;
        /** Overrides the organization and team the sandbox is created for. */
        scopeOverride?: { organizationId?: string; teamId?: string };
    }) => {
        const { sbx, log } = fakeSandbox(opts.sandbox ?? {});
        (Sandbox as any).create = jest.fn().mockResolvedValue(sbx);
        const config = {
            get: (key: string) =>
                ({
                    API_E2B_KEY: 'key',
                    API_NODE_ENV: 'test',
                    ...(opts.template !== false && {
                        API_E2B_TEMPLATE_ID: 'tpl',
                    }),
                    // setupProxy throws: host without password.
                    ...(opts.gitProxyMisconfigured && {
                        E2B_PROXY_HOST: '192.0.2.1',
                    }),
                })[key],
        };
        const egress = policy(
            opts.route,
            opts.fallback ?? (opts.paidPlan === false ? 'plan' : 'allowed'),
            opts.why,
        );
        const service = new E2BSandboxService(config as any, egress);
        const logged = jest.fn();
        const realLogger = (service as any).logger;
        (service as any).logger = new Proxy(realLogger, {
            get: (target, prop) =>
                prop === 'log' || prop === 'warn'
                    ? (entry: unknown) => {
                          logged(entry);
                          return target[prop](entry);
                      }
                    : target[prop],
        });
        const result = service.createSandboxWithRepo({
            cloneUrl: 'https://github.com/acme/api.git',
            authToken: 'tok',
            branch: 'feature',
            prNumber: 1,
            platform: PlatformType.GITHUB,
            sandboxMetadata: { stage: 'review' },
            ...(opts.scoped !== false && { organizationId: ORG, teamId: TEAM }),
            ...opts.scopeOverride,
        });
        return { result, egress, log, sbx, logged };
    };

    /** The one `[egress] route=` line the sandbox wrote. */
    const routeLines = (logged: jest.Mock) =>
        logged.mock.calls
            .map(([entry]) => entry as { message: string; metadata: any })
            .filter((e) => e.message?.startsWith('[egress] route='));

    const clones = (log: { cmd: string; onProxy: boolean }[]) =>
        log.filter((l) => l.cmd.includes('git init'));
    const touchesNetwork = (log: { cmd: string }[]) =>
        log.some((l) => l.cmd.includes('iptables'));

    it('leaves the network alone for a team that needs the fixed IP', async () => {
        const { result, log, egress } = await create({ route: 'fixed_ip' });
        await result;
        expect(egress.decide).toHaveBeenCalledWith({
            organizationId: ORG,
            teamId: TEAM,
        });
        expect(touchesNetwork(log)).toBe(false);
        expect(clones(log)).toHaveLength(1);
    });

    it('takes the sandbox off the proxy, as root, before the repository is cloned', async () => {
        const { result, log, egress } = await create({ route: 'direct' });
        await result;
        const leave = log.findIndex((l) =>
            l.cmd.includes('iptables -t nat -I OUTPUT 1'),
        );
        const clone = log.findIndex((l) => l.cmd.includes('git init'));
        expect(leave).toBeGreaterThanOrEqual(0);
        expect(log[leave].user).toBe('root');
        expect(leave).toBeLessThan(clone);
        expect(clones(log)).toEqual([
            expect.objectContaining({ onProxy: false }),
        ]);
        expect(egress.markFixedIpRequired).not.toHaveBeenCalled();
    });

    it('clones through the fixed IP and marks the team when the Git host refuses the direct clone', async () => {
        const { result, log, egress, sbx } = await create({
            route: 'direct',
            sandbox: { directClone: 'refused' },
        });
        const instance = await result;
        expect(instance.sandboxId).toBe('sbx-1');
        expect(sbx.kill).not.toHaveBeenCalled();
        expect(clones(log).map((c) => c.onProxy)).toEqual([false, true]);
        expect(egress.markFixedIpRequired).toHaveBeenCalledWith(
            { organizationId: ORG, teamId: TEAM },
            'ip_allow_list',
        );
    });

    it('goes back to the fixed IP before cloning when the Git host cannot be reached direct', async () => {
        const { result, log, egress } = await create({
            route: 'direct',
            sandbox: { reachable: false },
        });
        await result;
        expect(clones(log).map((c) => c.onProxy)).toEqual([true]);
        expect(egress.markFixedIpRequired).toHaveBeenCalledWith(
            { organizationId: ORG, teamId: TEAM },
            'unreachable',
        );
    });

    it('clones direct when the reachability check itself could not run: that proves nothing', async () => {
        const { result, log, egress } = await create({
            route: 'direct',
            sandbox: { reachCheck: 'sandbox-error' },
        });
        await result;
        expect(clones(log).map((c) => c.onProxy)).toEqual([false]);
        expect(egress.markFixedIpRequired).not.toHaveBeenCalled();
    });

    it('still clones through the fixed IP when the git-only proxy setup fails on the way back', async () => {
        const { result, log, egress, sbx } = await create({
            route: 'direct',
            sandbox: { directClone: 'refused' },
            gitProxyMisconfigured: true,
        });
        const instance = await result;
        expect(instance.sandboxId).toBe('sbx-1');
        expect(sbx.kill).not.toHaveBeenCalled();
        expect(clones(log).map((c) => c.onProxy)).toEqual([false, true]);
        expect(egress.markFixedIpRequired).toHaveBeenCalled();
    });

    it('marks nothing when the clone fails on the fixed IP too: that is not an egress problem', async () => {
        const { result, egress } = await create({
            route: 'direct',
            sandbox: { directClone: 'refused', proxyClone: 'fails' },
        });
        await expect(result).rejects.toBeDefined();
        expect(egress.markFixedIpRequired).not.toHaveBeenCalled();
    });

    it('stays on the fixed IP when the sandbox cannot be taken off the proxy', async () => {
        const { result, log, egress } = await create({
            route: 'direct',
            sandbox: { cannotLeaveProxy: true },
        });
        await result;
        expect(clones(log).map((c) => c.onProxy)).toEqual([true]);
        expect(log.some((l) => l.cmd.includes('/dev/tcp/'))).toBe(false);
        expect(egress.markFixedIpRequired).not.toHaveBeenCalled();
    });

    it('never sends a team whose plan has no fixed IP back to the proxy when its Git host refuses the direct clone', async () => {
        const { result, log, egress } = await create({
            route: 'direct',
            paidPlan: false,
            sandbox: { directClone: 'refused' },
        });
        const error = await result.catch((e) => e);
        expect(error).toBeInstanceOf(FixedEgressIpUnavailableError);
        expect(error.message).toContain('Teams and Enterprise');
        expect(error.message).toContain('only accepts allowlisted IPs');
        expect(error.message).not.toMatch(
            /ip_allow_list|unreachable|forbidden/,
        );
        expect(error.reason).toBe('ip_allow_list');
        expect(error.blockedBy).toBe('plan');
        expect(clones(log).map((c) => c.onProxy)).toEqual([false]);
        expect(
            log.some((l) => l.cmd.includes('iptables -t nat -A OUTPUT')),
        ).toBe(false);
        expect(egress.markFixedIpRequired).not.toHaveBeenCalled();
    });

    it('tells a team whose plan has no fixed IP why, when its Git host cannot be reached direct', async () => {
        const { result, log } = await create({
            route: 'direct',
            paidPlan: false,
            sandbox: { reachable: false },
        });
        const error = await result.catch((e) => e);
        expect(error).toBeInstanceOf(FixedEgressIpUnavailableError);
        expect(error.reason).toBe('unreachable');
        expect(clones(log)).toHaveLength(0);
    });

    it('gives a team whose plan has no fixed IP the clone error itself when it does not look like a firewall', async () => {
        const { result } = await create({
            route: 'direct',
            paidPlan: false,
            sandbox: { directClone: 'bad-credentials' },
        });
        const error = await result.catch((e) => e);
        expect(error).not.toBeInstanceOf(FixedEgressIpUnavailableError);
        expect(String(error?.stderr ?? error?.message)).toContain(
            'Authentication failed',
        );
    });

    it('respects a team that turned the fixed IP off by hand, and says how to turn it on', async () => {
        const { result, log, egress } = await create({
            route: 'direct',
            fallback: 'turned_off',
            sandbox: { directClone: 'refused' },
        });
        const error = await result.catch((e) => e);
        expect(error).toBeInstanceOf(FixedEgressIpUnavailableError);
        expect(error.blockedBy).toBe('turned_off');
        expect(error.message).toContain('Organization settings > General');
        expect(clones(log).map((c) => c.onProxy)).toEqual([false]);
        expect(egress.markFixedIpRequired).not.toHaveBeenCalled();
    });

    it('retries through the fixed IP and marks the team when the policy cannot answer', async () => {
        const { result, log, egress } = await create({
            route: 'direct',
            fallback: 'throws',
            sandbox: { directClone: 'refused' },
        });
        await result;
        expect(clones(log).map((c) => c.onProxy)).toEqual([false, true]);
        expect(egress.markFixedIpRequired).toHaveBeenCalledWith(
            { organizationId: ORG, teamId: TEAM },
            'ip_allow_list',
        );
    });

    it("gives a team whose plan has no fixed IP git's own 403 when it is not the IP allow list", async () => {
        const { result } = await create({
            route: 'direct',
            paidPlan: false,
            sandbox: { directClone: 'no-repo-permission' },
        });
        const error = await result.catch((e) => e);
        expect(error).not.toBeInstanceOf(FixedEgressIpUnavailableError);
        expect(String(error?.stderr)).toContain(
            'Write access to repository not granted',
        );
    });

    it("gives a team whose plan has no fixed IP git's own error when the host name does not resolve", async () => {
        const { result } = await create({
            route: 'direct',
            paidPlan: false,
            sandbox: { directClone: 'dns' },
        });
        const error = await result.catch((e) => e);
        expect(error).not.toBeInstanceOf(FixedEgressIpUnavailableError);
        expect(String(error?.stderr)).toContain('Could not resolve host');
    });

    it('keeps the fixed IP, without asking, for a sandbox that does not say which team it serves', async () => {
        const { result, log, egress } = await create({
            route: 'direct',
            scoped: false,
        });
        await result;
        expect(egress.decide).not.toHaveBeenCalled();
        expect(touchesNetwork(log)).toBe(false);
    });

    it('does not ask without the template: there is no proxy to take the sandbox off', async () => {
        const { result, egress } = await create({
            route: 'direct',
            template: false,
        });
        await result;
        expect(egress.decide).not.toHaveBeenCalled();
    });

    it('logs one route line per sandbox with the organization, the team and why', async () => {
        const { result, logged } = await create({ route: 'direct' });
        await result;
        expect(routeLines(logged)).toEqual([
            expect.objectContaining({
                message: '[egress] route=direct (not_marked)',
                metadata: expect.objectContaining({
                    organizationId: ORG,
                    teamId: TEAM,
                    route: 'direct',
                    why: 'not_marked',
                }),
            }),
        ]);
    });

    it("logs the policy's own reason, not one read off the route", async () => {
        for (const [route, why] of [
            ['fixed_ip', 'rollout_off'],
            ['direct', 'not_in_plan'],
        ] as const) {
            const { result, logged } = await create({ route, why });
            await result;
            expect(routeLines(logged)).toEqual([
                expect.objectContaining({
                    message: `[egress] route=${route} (${why})`,
                    metadata: expect.objectContaining({ route, why }),
                }),
            ]);
        }
    });

    it('logs the fixed IP with the reason when the sandbox cannot be taken off the proxy', async () => {
        const { result, logged } = await create({
            route: 'direct',
            sandbox: { cannotLeaveProxy: true },
        });
        await result;
        expect(routeLines(logged)).toEqual([
            expect.objectContaining({
                message: '[egress] route=fixed_ip (bypass_failed)',
            }),
        ]);
        expect(logged).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining(
                    'could not take the sandbox off the egress proxy',
                ),
                metadata: expect.objectContaining({
                    organizationId: ORG,
                    teamId: TEAM,
                }),
            }),
        );
    });

    it('keeps the fixed IP, and says so, when the route decision itself fails', async () => {
        const { result, logged, log } = await create({
            route: 'direct',
            why: 'throws',
        });
        await result;
        expect(touchesNetwork(log)).toBe(false);
        expect(routeLines(logged)).toEqual([
            expect.objectContaining({
                message: '[egress] route=fixed_ip (policy_failed)',
            }),
        ]);
    });

    it('decides nothing for a sandbox with an organization but no team, nor a team but no organization', async () => {
        for (const scopeOverride of [
            { teamId: undefined },
            { organizationId: undefined },
        ]) {
            const { result, logged, egress, log } = await create({
                route: 'direct',
                scopeOverride,
            });
            await result;
            expect(egress.decide).not.toHaveBeenCalled();
            expect(touchesNetwork(log)).toBe(false);
            expect(routeLines(logged)).toEqual([
                expect.objectContaining({
                    message: '[egress] route=fixed_ip (no_scope)',
                }),
            ]);
        }
    });

    it('warns about the proxy only when the sandbox could not leave it', async () => {
        const { result, logged } = await create({ route: 'direct' });
        await result;
        expect(logged).not.toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining(
                    'could not take the sandbox off the egress proxy',
                ),
            }),
        );
    });

    it('logs why a sandbox without the template keeps the fixed IP', async () => {
        const { result, logged } = await create({
            route: 'direct',
            template: false,
        });
        await result;
        expect(routeLines(logged)).toEqual([
            expect.objectContaining({
                message: '[egress] route=fixed_ip (no_template)',
            }),
        ]);
    });

    it('never tells the sandbox provider which organization or team it serves', async () => {
        const { result } = await create({ route: 'direct' });
        await result;
        const metadata = JSON.stringify(
            (Sandbox as any).create.mock.calls[0][1].metadata,
        );
        expect(metadata).not.toContain(ORG);
        expect(metadata).not.toContain(TEAM);
    });
});

describe('fixedIpReasonFrom', () => {
    const exitError = (stderr: string) =>
        new (CommandExitError as any)({ stdout: '', stderr, exitCode: 128 });

    it('reads a GitHub IP allow list refusal', () => {
        expect(
            fixedIpReasonFrom(
                exitError('the org has an IP allow list enabled'),
            ),
        ).toBe('ip_allow_list');
    });

    it('reads a 403 without an allow list message as forbidden', () => {
        expect(
            fixedIpReasonFrom(
                exitError(
                    "fatal: unable to access 'https://gitlab.acme.test/x.git/': The requested URL returned error: 403",
                ),
            ),
        ).toBe('forbidden');
    });

    it('reads a connection that never got through as unreachable', () => {
        expect(
            fixedIpReasonFrom(
                new Error(
                    'Git clone failed: Failed to connect to git.acme.test port 443: Connection timed out',
                ),
            ),
        ).toBe('unreachable');
    });

    it('calls anything else other', () => {
        expect(
            fixedIpReasonFrom(exitError("fatal: couldn't find remote ref")),
        ).toBe('other');
    });
});
