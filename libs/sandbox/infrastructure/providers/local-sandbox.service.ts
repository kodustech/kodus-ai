import {
    repositoryGrepArgs,
    type RepositoryGrepOptions,
} from '@libs/common/utils/repository-grep';
import { buildGitAuthHeader } from './git-auth-header';
import {
    GIT_MESSAGES_ENV,
    commitIdObjectFormat,
    objectFormatInitArgs,
    refusedObjectFormat,
    type GitObjectFormat,
} from './git-object-format';
import { withJudgedGitRedirects } from '@libs/llm/gateway-address-guard';
import { createLogger } from '@libs/core/log/logger';
import { PlatformType } from '@libs/core/domain/enums';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { exec, execFile, ExecFileOptions, spawn } from 'child_process';
import {
    lstat,
    mkdtemp,
    open,
    readFile,
    realpath,
    rm,
    writeFile,
    mkdir,
} from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import { constants as fsConstants } from 'fs';
import { tmpdir } from 'os';
import { basename, isAbsolute, join, relative, sep } from 'path';
import { promisify } from 'util';

import {
    CreateSandboxParams,
    ISandboxProvider,
    SandboxInstance,
    SandboxRunOptions,
    SandboxRunResult,
} from '@libs/sandbox/domain/contracts/sandbox.provider';
import { RemoteCommands } from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';
import {
    fetchSubmodules,
    isContainedRelativePath,
    SubmoduleGitHost,
} from '@libs/sandbox/infrastructure/providers/submodule-fetch';
import { isLocalSandboxPath } from '@libs/sandbox/infrastructure/services/local-sandbox-cleanup.service';
import { sedLineRange } from '@libs/sandbox/infrastructure/providers/read-within-root';
import { hasParentDirSegment } from '@libs/sandbox/infrastructure/providers/path-segments';

const execFileAsync = promisify(execFile);

/**
 * Clone budget. 120s is tight for large monorepos — a shallow fetch of a PR
 * ref on a repo the size of Keycloak or cal.com can exceed it, and the review
 * then runs with no sandbox at all. Overridable so a deployment that reviews
 * big repositories can raise it.
 */
const CLONE_TIMEOUT_MS =
    Number(process.env.API_SANDBOX_CLONE_TIMEOUT_MS) || 120_000;
// Submodule fetch is best-effort and must never hold a review hostage — see
// `fetchSubmodules` below.
const SUBMODULES_TIMEOUT_MS = 120_000;
const CMD_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 5 * 1024 * 1024; // 5 MB — cap output to prevent memory issues

/**
 * Per-program argument blocklist for `exec`. The command whitelist admits
 * `find` and `fd` as read-only finders, but both accept flags that run an
 * arbitrary program (`-exec`/`-execdir`/`-ok` on find, `-x`/`-X`/`--exec` on
 * fd) — host RCE on a self-hosted worker — or that write/delete files
 * (`-delete`, `-fprint*`, `-fls`). Other readers accept flags that follow
 * symlinks out of the clone (`find -L/-H/-follow`, `fd -L/--follow`, `grep
 * -R/--dereference-recursive/--dereference`, ast-grep `--follow`), or rewrite
 * files (ast-grep `-U/--update-all`). A flag matched here fails the command.
 * Programs with no entry (cat/head/tail) carry no such flag and pass through.
 *
 * Why `--follow` matters even with the per-argument symlink check below: that
 * check canonicalizes the paths passed as arguments, but `ast-grep . --follow`
 * passes `.` (inside the clone) and the walker then descends into a symlinked
 * directory it discovers during traversal — a path that was never an argument,
 * so the realpath check never sees it. The follower flags must be refused
 * outright for every traversing reader.
 */
const DANGEROUS_FLAGS: Record<string, readonly string[]> = {
    'find': [
        '-exec',
        '-execdir',
        '-ok',
        '-okdir',
        '-delete',
        '-fprint',
        '-fprintf',
        '-fprint0',
        '-fls',
        '-L',
        '-H',
        '-follow',
        '-files0-from',
    ],
    'fd': [
        '-x',
        '-X',
        '--exec',
        '--exec-batch',
        '-L',
        '--follow',
        // fd's other name for --follow.
        '--dereference',
    ],
    // -S is BSD grep's follow-links switch for a recursive search.
    'grep': ['-R', '-S', '--dereference-recursive', '--dereference'],
    'sg': ['-U', '--update-all', '--follow'],
    'ast-grep': ['-U', '--update-all', '--follow'],
    // Options that read the paths to open from a file, so the path is
    // never an argument this check sees.
    'wc': ['--files0-from'],
    // -m/-C load or compile a magic file; -f/--files-from read the paths.
    'file': ['-f', '--files-from', '-m', '--magic-file', '-C', '--compile'],
};

/**
 * Whether an argument is one of a program's refused flags, with or without a
 * joined value (`--exec=sh`).
 *
 * The GNU tools take any beginning of a long option that names only one
 * (`--deref` is `--dereference-recursive`, `--files0` is `--files0-from`), so
 * an argument that is the beginning of a refused long option is refused too,
 * whichever program it is for. The cost is an option nobody writes: a
 * beginning shared with an allowed option is ambiguous to the tool itself.
 */
export function isRefusedFlag(program: string, arg: string): boolean {
    const refused = DANGEROUS_FLAGS[program];
    if (!refused) {
        return false;
    }
    const name = arg.split('=', 1)[0];
    if (refused.includes(name)) {
        return true;
    }
    return (
        name.startsWith('--') &&
        name.length > 2 &&
        refused.some((flag) => flag.startsWith(name))
    );
}

/**
 * Short-flag characters that carry the same danger as the long forms when they
 * appear inside a `-abc` cluster. clap (fd, ast-grep) and getopt (grep) let a
 * short flag's value glue on (`-xsh` == `-x sh`) and let booleans stack before
 * it (`-Lx` == `-L -x`, `-Rn` == `-R -n`), so the anchored `^-x$`/`^-R$` tests
 * above miss them. The cluster is rejected when it contains any of these chars
 * — failing closed on a grep/fd argument that happens to glue a dangerous
 * letter after a value flag is far cheaper than an exec/symlink-escape bypass,
 * and the long form or a separate token is always available. `find` does not
 * cluster short flags, so it has no entry and keeps its exact match above.
 */
const DANGEROUS_SHORT_FLAGS: Record<string, Set<string>> = {
    'fd': new Set(['x', 'X', 'L']),
    'file': new Set(['f', 'm', 'C']),
    'grep': new Set(['R', 'S']),
    'sg': new Set(['U']),
    'ast-grep': new Set(['U']),
};

/**
 * Variables that tell git which repository to work on. They outrank `-C` and
 * `cwd`: a process started from a git hook (the pre-push test suite) inherits
 * GIT_DIR, and `git init <tempDir>` then re-initialized the caller's
 * repository (core.bare=true, core.hooksPath=/dev/null) instead of creating
 * the sandbox's own. Everything the sandbox runs must resolve its own clone.
 */
const GIT_REPOSITORY_ENV = [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
    'GIT_NAMESPACE',
];

/**
 * Whether a `relative(root, x)` result leaves the root: `..` itself, a `../`
 * prefix, or another drive or root (an absolute result). A name that only
 * starts with dots (`..hidden`, `...`) stays inside.
 */
function escapesRoot(rel: string): boolean {
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * Every path an argument can name: the argument itself, the value of a
 * joined long option (`--files0-from=/etc/example`), and the value glued
 * to a short option. Short options stack before the one that takes the value
 * (`-ir/etc/passwd` is `-i -r /etc/passwd`), and which letter takes a value
 * differs per program, so every ending of a short group is a candidate
 * (`-f/etc/passwd`, `-nf/etc/passwd`, `-irlink`). Each one is checked as a
 * path.
 */
export function argumentPaths(arg: string): string[] {
    const paths = [arg];
    const eq = arg.indexOf('=');
    if (arg.startsWith('-') && eq > 0) {
        paths.push(arg.slice(eq + 1));
    }
    if (/^-[^-]/.test(arg)) {
        for (let start = 2; start < arg.length; start++) {
            paths.push(arg.slice(start));
        }
    }
    return paths;
}

export type ParsedPipeline =
    { stages: string[][] } | { unsupported: 'syntax' | 'quote' };

/**
 * Splits a command into the programs of a pipeline and their words, for the
 * subset the local sandbox runs: words, single and double quotes, and `|`
 * between programs. `2>&1` as a word is accepted and dropped (both streams
 * are captured anyway). Any other operator outside quotes, and a quote left
 * open, is refused.
 *
 * A backslash before a quote gives that quote, so a value quoted for a shell
 * (`'it'\''s'`) is one word, as a shell would give it. Any other backslash is
 * kept as written (`a\.b` in a pattern, `..\x` in a path).
 *
 * The words read here are the exact arguments each program receives, so what
 * is validated is what runs.
 */
export function parsePipeline(command: string): ParsedPipeline {
    const stages: string[][] = [];
    let words: string[] = [];
    let word = '';
    let inWord = false;

    const endWord = () => {
        if (inWord) words.push(word);
        word = '';
        inWord = false;
    };
    const endStage = () => {
        endWord();
        if (words.length > 0) stages.push(words);
        words = [];
    };

    for (let i = 0; i < command.length; i++) {
        const ch = command[i];

        if (/\s/.test(ch)) {
            endWord();
            continue;
        }

        if (!inWord && command.startsWith('2>&1', i)) {
            const after = command[i + 4];
            if (after === undefined || /\s/.test(after) || after === '|') {
                i += 3;
                continue;
            }
        }

        if (ch === "'") {
            const close = command.indexOf("'", i + 1);
            if (close < 0) return { unsupported: 'quote' };
            word += command.slice(i + 1, close);
            inWord = true;
            i = close;
            continue;
        }

        if (ch === '"') {
            let j = i + 1;
            for (; j < command.length && command[j] !== '"'; j++) {
                if (command[j] === '\\' && command[j + 1] === '"') j++;
                word += command[j];
            }
            if (j >= command.length) return { unsupported: 'quote' };
            inWord = true;
            i = j;
            continue;
        }

        if (ch === '\\' && (command[i + 1] === "'" || command[i + 1] === '"')) {
            word += command[++i];
            inWord = true;
            continue;
        }

        if (ch === '|') {
            if (command[i + 1] === '|') return { unsupported: 'syntax' };
            endStage();
            continue;
        }

        if ('<>;&'.includes(ch)) return { unsupported: 'syntax' };

        word += ch;
        inWord = true;
    }
    endStage();

    return { stages };
}

/** Whether a path leaves the checkout by itself: absolute, or a `..` segment. */
export function namesOutsidePath(path: string): boolean {
    return (
        isAbsolute(path) ||
        path.startsWith('/') ||
        /(^|[/\\])\.\.($|[/\\])/.test(path)
    );
}

/** Directories of the checkout Kodus itself writes to (graph, linked repos). */
export const RESERVED_CHECKOUT_DIRS = ['.kodus-graph', '_linked'];

/**
 * ast-grep reads `sgconfig.yml` from the checkout when no config is named,
 * and its `customLanguages` entries load shared libraries from the
 * checkout. The sandbox names this neutral config on every ast-grep
 * run; a config the command names must be exactly this text.
 */
export const NEUTRAL_AST_GREP_CONFIG = 'ruleDirs: []\n';
const AST_GREP_PROGRAMS = new Set(['sg', 'ast-grep']);
const AST_GREP_SUBCOMMANDS = new Set([
    'run',
    'scan',
    'test',
    'new',
    'lsp',
    'completions',
    'help',
]);

/** The config files an ast-grep argument list names (`--config`, `-c`). */
export function astGrepConfigArgs(args: string[]): string[] | null {
    const named: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--') break;
        if (arg === '--config' || arg === '-c') {
            if (i + 1 >= args.length) return null;
            named.push(args[++i]);
        } else if (arg.startsWith('--config=')) {
            named.push(arg.slice('--config='.length));
        } else if (/^-c./.test(arg)) {
            named.push(arg.slice(arg[2] === '=' ? 3 : 2));
        }
    }
    return named;
}

/**
 * What any program needs to run: where programs are, a home, the locale and
 * the time zone. The worker's environment also holds the database password,
 * the crypto key and the LLM keys; a child process started on a pull
 * request's checkout gets none of it, only the names listed here.
 */
const RUN_ENV = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'LANG',
    'LANGUAGE',
    'LC_ALL',
    'LC_CTYPE',
    'TZ',
    'TMPDIR',
];

/**
 * What git also needs to reach the git server from a customer's network: the
 * proxy (curl's names, both cases; the URL can carry the proxy's password, so
 * only git gets it) and the CA bundle a self-managed server's certificate is
 * signed by.
 */
const GIT_NETWORK_ENV = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'GIT_SSL_CAINFO',
    'GIT_SSL_CAPATH',
    'GIT_SSL_NO_VERIFY',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'CURL_CA_BUNDLE',
];

function inheritedEnv(
    names: readonly string[],
    extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const name of names) {
        if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    Object.assign(env, extra);
    for (const key of GIT_REPOSITORY_ENV) {
        delete env[key];
    }
    return env;
}

/**
 * The environment of git and of the product's own shell commands (`run`,
 * which also fetches linked repositories and history over the network): what
 * a program needs to run plus the proxy and CA settings, then `extra`, never
 * a variable that relocates git.
 */
export function sandboxEnv(
    extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
    return inheritedEnv([...RUN_ENV, ...GIT_NETWORK_ENV], extra);
}

/**
 * The environment of a command the agent runs on the checkout (readers such
 * as grep, find, ast-grep): what a program needs to run, then `extra`. No
 * proxy: these commands have no reason to reach the network.
 */
export function sandboxCommandEnv(
    extra?: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
    return inheritedEnv(RUN_ENV, extra);
}

@Injectable()
export class LocalSandboxService implements ISandboxProvider {
    private readonly logger = createLogger(LocalSandboxService.name);

    // ConfigService is kept on the constructor signature so SandboxModule's
    // factory can call `new LocalSandboxService(configService)` uniformly with
    // E2BSandboxService — but no longer used internally now that
    // `isAvailable()` always returns true (the module owns provider
    // selection).
    constructor(_configService: ConfigService) {}

    isAvailable(): boolean {
        // If SandboxModule instantiated us, we're the chosen provider — the
        // module already weighed `SANDBOX_PROVIDER` and `API_E2B_KEY`. Don't
        // second-guess it here, otherwise self-hosted setups (auto + no E2B
        // key → LocalSandbox) silently fall back to NullSandbox in the
        // lease manager and never clone the repo.
        return true;
    }

    async createSandboxWithRepo(
        params: CreateSandboxParams,
    ): Promise<SandboxInstance> {
        const {
            cloneUrl,
            authToken,
            authUsername,
            branch,
            prNumber,
            platform,
            checkoutSha,
            unifiedDiff,
            baseBranch,
        } = params;

        const tempDir = await mkdtemp(join(tmpdir(), 'kodus-sandbox-'));

        try {
            // No auth token → anonymous clone (works for public repos and
            // is what trial users without --github-pat get). Skipping the
            // header builder also avoids Bitbucket's "username required"
            // throw when both token and username are empty.
            const authHeader = authToken
                ? this.buildAuthHeader(platform, authToken, authUsername)
                : '';
            const refspec =
                checkoutSha != null
                    ? checkoutSha
                    : prNumber != null
                      ? this.getPrRefspec(platform, prNumber, cloneUrl, branch)
                      : `refs/heads/${branch}`;
            const localRef =
                checkoutSha != null
                    ? 'cli-base'
                    : prNumber != null
                      ? 'pr-head'
                      : 'cli-head';

            // Pass auth header via env vars instead of -c args
            // to keep the token out of ps/proc/cmdline.
            // The git host can be the org's (a self-managed server): resolved
            // and judged, then pinned, so git dials the address that was
            // judged; a redirect is followed with every hop judged and the
            // fetch runs again where it led, with the auth header only when
            // that is the same origin (gateway-address-guard.ts).
            const envFor = (gitConfig: Array<[string, string]>) => {
                const env: Record<string, string> = sandboxEnv(
                    GIT_MESSAGES_ENV,
                ) as any;
                if (gitConfig.length) {
                    env.GIT_CONFIG_COUNT = String(gitConfig.length);
                    gitConfig.forEach(([key, value], i) => {
                        env[`GIT_CONFIG_KEY_${i}`] = key;
                        env[`GIT_CONFIG_VALUE_${i}`] = value;
                    });
                }
                return env;
            };

            const initAndFetch = async (format?: GitObjectFormat) => {
                await execFileAsync(
                    'git',
                    [
                        'init',
                        ...(format ? objectFormatInitArgs(format) : []),
                        tempDir,
                    ],
                    {
                        timeout: CLONE_TIMEOUT_MS,
                        env: sandboxEnv(),
                    },
                );

                // Disable all git hooks to prevent arbitrary code execution
                // from untrusted repos (post-checkout, post-merge, etc.)
                await execFileAsync(
                    'git',
                    ['-C', tempDir, 'config', 'core.hooksPath', '/dev/null'],
                    { timeout: 5_000, env: sandboxEnv() },
                );

                return withJudgedGitRedirects(
                    cloneUrl,
                    authToken ? authHeader : undefined,
                    (url, pin) =>
                        execFileAsync(
                            'git',
                            [
                                '-C',
                                tempDir,
                                'fetch',
                                params.includeParentCommit
                                    ? '--depth=2'
                                    : '--depth=1',
                                // What follows is a repository and a
                                // refspec, whatever they begin with.
                                '--',
                                url,
                                `${refspec}:${localRef}`,
                            ],
                            {
                                timeout: CLONE_TIMEOUT_MS,
                                env: envFor(pin),
                            } as ExecFileOptions,
                        ),
                );
            };

            // The repository starts in git's default object format; a remote
            // in the other one (SHA-256 vs SHA-1) is refused, so the checkout
            // starts over in the format the server named (#2960). Same url,
            // same judged hops, same token scope: nothing new reaches the
            // network, and any other failure is not retried.
            // A full commit id says its format already; starting there avoids
            // a fetch git answers with `couldn't find remote ref`.
            const startedIn = commitIdObjectFormat(checkoutSha);
            let fetched: Awaited<ReturnType<typeof initAndFetch>>;
            try {
                fetched = await initAndFetch(startedIn);
            } catch (error: any) {
                const format = await refusedObjectFormat(
                    typeof error?.stderr === 'string' ? error.stderr : '',
                    startedIn,
                    async () =>
                        (
                            await execFileAsync(
                                'git',
                                [
                                    '-C',
                                    tempDir,
                                    'rev-parse',
                                    '--show-object-format',
                                ],
                                { timeout: 5_000, env: sandboxEnv() },
                            )
                        ).stdout,
                );
                if (!format || format === startedIn) throw error;
                this.logger.warn({
                    message: `[SANDBOX] Remote uses ${format} objects; checking out again in that format`,
                    context: LocalSandboxService.name,
                    metadata: { prNumber, format },
                });
                await rm(join(tempDir, '.git'), {
                    recursive: true,
                    force: true,
                });
                fetched = await initAndFetch(format);
            }
            const fetchUrl = fetched.url;
            const fetchEnv = envFor(fetched.pin);

            await execFileAsync('git', ['-C', tempDir, 'checkout', localRef], {
                timeout: CLONE_TIMEOUT_MS,
                env: sandboxEnv(),
            });

            // Only a submodule declared identically on the BASE branch is
            // fetched, so the base has to be in the checkout first. The token
            // here is the self-hosted customer's own OAuth token or PAT and
            // reaches every project they can see, so failing to fetch the
            // base means fetching no submodule at all — see
            // `baseDeclaredDumpArgs`.
            let baseRef: string | undefined;
            if (baseBranch) {
                const localBaseRef = `refs/remotes/origin/${baseBranch}`;
                try {
                    await execFileAsync(
                        'git',
                        [
                            '-C',
                            tempDir,
                            'fetch',
                            '--depth=1',
                            '--',
                            fetchUrl,
                            `refs/heads/${baseBranch}:${localBaseRef}`,
                        ],
                        {
                            timeout: CLONE_TIMEOUT_MS,
                            env: fetchEnv,
                        } as ExecFileOptions,
                    );
                    baseRef = localBaseRef;
                } catch (error) {
                    this.logger.warn({
                        message: `[SUBMODULES] Could not fetch base branch ${baseBranch}; no submodule will be fetched`,
                        context: LocalSandboxService.name,
                        error:
                            error instanceof Error
                                ? error
                                : new Error(String(error)),
                        metadata: { prNumber, baseBranch },
                    });
                }
            }

            // The checkout above has no submodule handling, so every path the
            // repository declares in `.gitmodules` would otherwise be an empty
            // directory the agent reads as "this code does not exist" (#1939).
            await this.fetchSubmodules(
                tempDir,
                cloneUrl,
                authHeader,
                {
                    prNumber,
                },
                baseRef,
            );

            // CLI mode: replay the user's local diff on top of the
            // merge-base SHA, so the agent reviews the same code the user
            // sees locally — even when the branch isn't pushed and there
            // are uncommitted changes. Failure is non-fatal; we log and
            // proceed with the merge-base content.
            if (checkoutSha && unifiedDiff) {
                await this.applyLocalDiff(tempDir, unifiedDiff);
            }

            // Kodus writes into these directories of the checkout with shell
            // commands on this host. Whatever the repository holds under
            // these names is removed first, so every write and delete stays
            // inside the checkout; rm removes a symlink itself.
            for (const reserved of RESERVED_CHECKOUT_DIRS) {
                await rm(join(tempDir, reserved), {
                    recursive: true,
                    force: true,
                });
            }

            const capturedTempDir = tempDir;
            const cleanup = async () => {
                try {
                    await rm(capturedTempDir, { recursive: true, force: true });
                } catch (error) {
                    this.logger.warn({
                        message: `Failed to remove temp dir ${capturedTempDir}`,
                        context: LocalSandboxService.name,
                        error,
                    });
                }
            };

            return this.buildLocalSandboxInstance(capturedTempDir, cleanup);
        } catch (error) {
            try {
                await rm(tempDir, { recursive: true, force: true });
            } catch {
                // Ignore cleanup errors
            }
            throw error;
        }
    }

    /**
     * Build a usable sandbox for a local checkout a previous holder left on
     * this worker's disk. The lease manager's joiner path calls this so a
     * second consumer (chat while a review runs, or an overlapping review)
     * shares the existing checkout instead of getting a null sandbox.
     */
    async reconnectSandbox(sandboxId: string): Promise<SandboxInstance | null> {
        if (!isLocalSandboxPath(sandboxId)) return null;
        try {
            if (!(await lstat(sandboxId)).isDirectory()) return null;
        } catch {
            return null;
        }
        // The lease manager owns deletion when the last lease releases; a
        // reconnected consumer must never remove a checkout another one holds.
        return this.buildLocalSandboxInstance(sandboxId, async () => {});
    }

    private buildLocalSandboxInstance(
        repoDir: string,
        cleanup: () => Promise<void>,
    ): SandboxInstance {
        const remoteCommands = this.buildRemoteCommands(repoDir);

        // Privileged shell exec for infrastructure callers (graph build,
        // AST extraction, sandbox bootstrap). Unlike `remoteCommands.exec`
        // this does NOT whitelist programs — it runs the command through
        // /bin/sh so mkdir, pipes, redirections, etc. work. That power
        // comes with a safety contract: **callers MUST shell-quote any
        // value that could come (directly or transitively) from user
        // input** (PR filenames, branch names, commit messages, etc.).
        //
        // As a runtime tripwire we reject command substitution (`$(...)`
        // and backticks) on the raw string. Internal infrastructure
        // commands have no legitimate need to spawn subshells, and a
        // leaked `$()` is the most common path from "string concatenation
        // bug" to RCE. The block is conservative by design — if a real
        // use case ever needs command substitution, it should opt in
        // explicitly instead of piggybacking on this entry point.
        const run = async (
            command: string,
            opts?: SandboxRunOptions,
        ): Promise<SandboxRunResult> => {
            // The local sandbox is the worker's own host: there is no
            // root channel, and none is ever opened from a review.
            if (opts?.asRoot) {
                return {
                    stdout: '',
                    stderr: 'Running as root is not available in the local sandbox',
                    exitCode: 1,
                };
            }
            if (/`|\$\(/.test(command)) {
                this.logger.warn({
                    message:
                        'Rejected sandbox.run command containing shell substitution',
                    context: LocalSandboxService.name,
                    metadata: {
                        preview: command.slice(0, 200),
                    },
                });
                return {
                    stdout: '',
                    stderr: 'Command substitution ($(...) / backticks) is not allowed in sandbox.run',
                    exitCode: 1,
                };
            }

            const execAsync = promisify(exec);
            try {
                const { stdout, stderr } = await execAsync(command, {
                    cwd: repoDir,
                    signal: opts?.signal,
                    timeout: opts?.timeoutMs ?? CMD_TIMEOUT_MS,
                    maxBuffer: MAX_BUFFER,
                    env: sandboxEnv(opts?.envs),
                });
                return {
                    stdout: stdout || '',
                    stderr: stderr || '',
                    exitCode: 0,
                };
            } catch (error: any) {
                opts?.signal?.throwIfAborted();
                return {
                    stdout: error.stdout || '',
                    stderr: error.stderr || '',
                    exitCode: error.code ?? 1,
                };
            }
        };

        const { readFile: sandboxReadFile, writeFile: sandboxWriteFile } =
            this.buildSandboxFileAccess(repoDir);

        return {
            remoteCommands,
            cleanup,
            type: 'local' as const,
            sandboxId: repoDir,
            repoDir,
            run,
            readFile: sandboxReadFile,
            writeFile: sandboxWriteFile,
        };
    }

    /**
     * Populate the submodules a repository declares, after the checkout.
     *
     * A thin adapter: the ORDER, the retries, the time budget and the logging
     * live in `fetchSubmodules`, shared with the E2B provider so the two
     * cannot drift. That matters more here than there — this provider runs
     * directly on the self-hosted customer's own machine, with no proxy in
     * between.
     */
    private async fetchSubmodules(
        repoDir: string,
        cloneUrl: string,
        authHeader: string,
        logMetadata: Record<string, unknown> = {},
        /** Base-branch ref; without it nothing is fetched. */
        baseRef?: string,
    ): Promise<void> {
        const host: SubmoduleGitHost = {
            readGitmodules: () =>
                readFile(join(repoDir, '.gitmodules'), 'utf8').catch(
                    () => null,
                ),
            git: (args, opts) =>
                execFileAsync('git', ['-C', repoDir, ...args], {
                    timeout: opts?.timeoutMs ?? CMD_TIMEOUT_MS,
                    // the inherited variables first so the scoped header wins, and note the
                    // header travels as GIT_CONFIG_VALUE_0 — never as a process
                    // argument, same as the clone above.
                    env: sandboxEnv(opts?.env),
                } as ExecFileOptions) as Promise<{ stdout: string }>,
            removeDir: async (relative) => {
                // Built from the submodule NAME in `.gitmodules`, written by
                // the pull request author, and this runs on the self-hosted
                // customer's own machine. The shared module rejects a name
                // with a `..` segment; the guard is repeated at the one place
                // that deletes recursively.
                if (!isContainedRelativePath(relative)) {
                    throw new Error(
                        `refusing to remove a path outside the checkout: ${relative}`,
                    );
                }
                await rm(join(repoDir, relative), {
                    recursive: true,
                    force: true,
                });
            },
        };

        await fetchSubmodules(host, {
            repoCloneUrl: cloneUrl,
            baseRef,
            authHeader: authHeader || undefined,
            totalBudgetMs: SUBMODULES_TIMEOUT_MS,
            stepTimeoutMs: CMD_TIMEOUT_MS,
            logger: this.logger,
            logContext: LocalSandboxService.name,
            logMetadata,
        });
    }

    private buildRemoteCommands(repoDir: string): RemoteCommands {
        return {
            grep: async (
                pattern: string,
                path: string,
                glob?: string,
                options?: RepositoryGrepOptions,
            ): Promise<string> => {
                await this.resolveSafePath(repoDir, path);

                // rg with --no-follow ensures symlinks are not followed during search.
                // cwd = repoDir so rg outputs relative paths (downstream expects "./src/foo.ts")
                // `-e` and `--`: a pattern or path starting with "-" is never
                // read as an rg flag (`--pre` would run a command).
                const args = [
                    '--no-heading',
                    '-n',
                    '--no-follow',
                    // rg lets the later glob win: the language include goes
                    // first, so the scan's excludes still apply to it.
                    ...(glob ? ['--glob', glob] : []),
                    ...repositoryGrepArgs(options),
                    '-e',
                    pattern,
                    '--',
                    path,
                ];

                try {
                    const { stdout } = await execFileAsync('rg', args, {
                        cwd: repoDir,
                        timeout: CMD_TIMEOUT_MS,
                        maxBuffer: MAX_BUFFER,
                    });
                    return stdout;
                } catch (error: any) {
                    // rg exits with code 1 when no matches found
                    if (error.code === 1) return '';
                    // A name with very many matches (generated docs) can print
                    // past the stdout cap. Keep the complete matches collected
                    // before it instead of failing the lookup, as the E2B
                    // sandbox answers with its head too (#3087).
                    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
                        const head = String(error.stdout ?? '');
                        const lastLine = head.lastIndexOf('\n');
                        return `${
                            lastLine >= 0 ? head.slice(0, lastLine + 1) : head
                        }\n[output truncated]`;
                    }
                    throw error;
                }
            },

            read: async (
                path: string,
                start: number,
                end: number,
                root?: string,
            ): Promise<string> => {
                // A linked repository is cloned under the checkout
                // (`<repoDir>/_linked/<slug>`); any other root is refused.
                if (
                    root !== undefined &&
                    !this.isPathInside(
                        await realpath(repoDir),
                        await realpath(root),
                    )
                ) {
                    throw new Error(
                        `Not a repository root of this sandbox: ${root}`,
                    );
                }
                const safePath = await this.resolveSafePath(
                    root ?? repoDir,
                    path,
                );
                // When start=0 and end=0, read the entire file (cat).
                // GNU sed rejects address 0 so we must avoid `sed -n '0,0p'`.
                if (start === 0 && end === 0) {
                    const { stdout } = await execFileAsync('cat', [safePath], {
                        timeout: CMD_TIMEOUT_MS,
                        maxBuffer: MAX_BUFFER,
                    });
                    return stdout;
                }
                const { stdout } = await execFileAsync(
                    'sed',
                    ['-n', sedLineRange(start, end), safePath],
                    { timeout: CMD_TIMEOUT_MS, maxBuffer: MAX_BUFFER },
                );
                return stdout;
            },

            listDir: async (
                path: string,
                maxDepth: number,
            ): Promise<string> => {
                // A path that does not exist is a REAL ABSENCE, not a failure to
                // look, and it is the ordinary case for this command's main
                // caller: `RepoLookup.exists` lists the PARENT of a candidate,
                // and a candidate like "<dir>/__tests__/<name>" usually has no
                // parent directory at all. resolveSafePath lstat()s the path, so
                // it raised ENOENT and the whole retrieval was abandoned — the
                // customer's rule was then reported unmet and never judged
                // (issue #1826).
                //
                // ENOENT is swallowed only AFTER resolveSafePath's validatePath
                // has run, so the traversal guard still applies; the symlink and
                // repo-boundary errors it raises are re-thrown untouched. This
                // mirrors resolveSafeWritePath, which already separates "not
                // there yet" from "not allowed".
                try {
                    await this.resolveSafePath(repoDir, path);
                } catch (error: any) {
                    if (error?.code === 'ENOENT') {
                        return '';
                    }
                    throw error;
                }
                // Use relative path with cwd so output paths are relative (consistent with grep)
                // -not -type l excludes symlinks from results
                try {
                    const { stdout } = await execFileAsync(
                        'find',
                        [
                            // A path starting with "-" is anchored so find
                            // reads it as a path, not an expression.
                            path.startsWith('-') ? `./${path}` : path,
                            '-maxdepth',
                            String(maxDepth),
                            '-type',
                            'f',
                            '-not',
                            '-type',
                            'l',
                        ],
                        {
                            cwd: repoDir,
                            timeout: CMD_TIMEOUT_MS,
                            maxBuffer: MAX_BUFFER,
                        },
                    );
                    return stdout;
                } catch (error: any) {
                    // Absence was already answered above, by the ENOENT branch
                    // of resolveSafePath. Reaching here means the path IS there
                    // and `find` still failed — unreadable, timed out, buffer
                    // exceeded. That is a broken lookup, and returning an empty
                    // listing would let a caller read it as "not there".
                    throw error;
                }
            },

            exec: async (
                command: string,
            ): Promise<{
                stdout: string;
                stderr: string;
                exitCode: number;
            }> => {
                // Strict whitelist — only allow programs that READ files. This
                // runs on the host machine with no container isolation, so any
                // program that evaluates code in the cloned repo is an RCE
                // vector: `cargo check` runs `build.rs`, `npx` resolves local
                // `node_modules/.bin/*` binaries that a PR can ship, `go
                // generate` runs `//go:generate` directives, `eslint` loads
                // custom plugins via `.eslintrc`, `tsc` can trigger module
                // resolution side effects, and `python`/`python3` are direct
                // code execution. Running those here means a malicious PR is
                // host RCE on the worker. They only stay safe inside the E2B
                // provider, which has real container isolation.
                const ALLOWED_PROGRAMS = new Set([
                    'sg', // ast-grep (macOS/homebrew)
                    'ast-grep', // ast-grep (npm global)
                    'cat',
                    'wc',
                    'head',
                    'tail',
                    'file',
                    'fd', // fast file finder (respects .gitignore)
                    'find', // fallback file finder
                    'grep', // text filter used in pipelines (e.g. `... | grep -v "Syntax OK"`)
                ]);

                if (!command.trim()) {
                    return { stdout: '', stderr: '', exitCode: 1 };
                }

                // Reject shell features we don't emulate up front. We support
                // only the subset the agent tools actually emit:
                //   - `2>&1` (accepted and stripped; stdout/stderr are captured
                //     separately below, so tools relying on it still see stderr)
                //   - top-level `|` pipelines between whitelisted programs
                // Anything else (`>`, `>>`, `<`, `;`, `&&`, `||`, backticks,
                // `$(...)`) would require real shell semantics we intentionally
                // don't provide, so we bail out instead of running it through
                // execFile where the operator would be passed as a literal arg
                // and confuse the underlying tool.
                // Command substitution (`...` / $(...)) is never legitimate
                // input for our tool commands. Check on the raw command first,
                // before any quote stripping, so a payload hidden inside a
                // quoted string (e.g. `cat "file-$(reboot)"`) can't slip past
                // the later "outside quotes" scan and — if this layer ever
                // gets wired to a real shell — execute.
                if (/`|\$\(/.test(command)) {
                    return {
                        stdout: `Command substitution is not allowed in local sandbox: ${command}`,
                        stderr: '',
                        exitCode: 1,
                    };
                }

                // One reading of the command gives the stages and the exact
                // words each program receives; everything below validates
                // those words.
                const parsed = parsePipeline(command);
                if ('unsupported' in parsed) {
                    return {
                        stdout: `Unsupported shell syntax in local sandbox: ${command}`,
                        stderr: '',
                        exitCode: 1,
                    };
                }
                if (parsed.stages.length === 0) {
                    return { stdout: '', stderr: '', exitCode: 1 };
                }

                const validated: Array<{ program: string; args: string[] }> =
                    [];
                for (const [program, ...args] of parsed.stages) {
                    if (!ALLOWED_PROGRAMS.has(program)) {
                        return {
                            stdout: `Program "${program}" is not allowed in local sandbox. Allowed: ${[...ALLOWED_PROGRAMS].join(', ')}`,
                            stderr: '',
                            exitCode: 1,
                        };
                    }

                    // Block path traversal anywhere in the argument list. The
                    // old implementation tried to skip flags + their values,
                    // but it assumed every flag takes a value — so a valueless
                    // flag right before a malicious path (e.g.
                    // `cat -n ../../../etc/passwd`) would skip the dangerous
                    // arg. Validate every argument instead; flags themselves
                    // never contain `..` or `/foo` so they will pass naturally.
                    //
                    // Allow `..` as part of pattern syntax (e.g. ripgrep
                    // `'$A..$B'`) by only flagging it when it appears as a
                    // path segment, and only treat absolute paths as traversal
                    // when they look like filesystem paths (start with `/`) —
                    // flag shorthands like `-n` or `--include` start with `-`,
                    // never `/`.
                    // Treat both separators so a Windows-style arg (`C:\x`,
                    // `..\etc`) is caught the same as POSIX (`/x`, `../etc`).
                    // `isAbsolute` is platform-aware; the extra `startsWith('/')`
                    // keeps POSIX absolute paths blocked even when running on
                    // Windows (defense in depth).
                    const hasTraversal = args.some((a) =>
                        argumentPaths(a).some(namesOutsidePath),
                    );
                    if (hasTraversal) {
                        return {
                            stdout: 'Arguments with path traversal (..) or absolute paths are not allowed.',
                            stderr: '',
                            exitCode: 1,
                        };
                    }

                    // Two of the whitelisted programs are file *finders* that
                    // also carry flags turning them into command runners or
                    // writers (`find -exec sh -c ...`, `fd -x ...`, `find
                    // -delete`), and several readers carry flags that follow
                    // symlinks out of the clone (`find -L`, `grep -R`). The
                    // whitelist alone does not make them read-only, so reject
                    // those flags per program. Readers without such flags
                    // (cat/head/tail) have no entry and pass through.
                    if (DANGEROUS_FLAGS[program]) {
                        const shortFlags = DANGEROUS_SHORT_FLAGS[program];
                        const bad = args.find((a) => {
                            // Long/exact forms, incl. the joined `--exec=sh`
                            // / `-x=sh`, and any beginning of a long one.
                            if (isRefusedFlag(program, a)) {
                                return true;
                            }
                            // Short-flag cluster (`-Rn`, `-xsh`, `-Lx`): a
                            // dangerous short can hide anywhere in it, glued or
                            // stacked. Reject the cluster if any dangerous char
                            // appears before an `=value`.
                            if (shortFlags && /^-[^-]/.test(a)) {
                                for (const ch of a.slice(1)) {
                                    if (ch === '=') break;
                                    if (shortFlags.has(ch)) return true;
                                }
                            }
                            return false;
                        });
                        if (bad) {
                            return {
                                stdout: `Flag "${bad}" is not allowed for "${program}" in local sandbox (it can execute, write, delete, or follow symlinks out of the repo).`,
                                stderr: '',
                                exitCode: 1,
                            };
                        }
                    }

                    if (AST_GREP_PROGRAMS.has(program)) {
                        const configArgs = await this.astGrepArgs(
                            repoDir,
                            args,
                        );
                        if (!configArgs) {
                            return {
                                stdout: `"${program}" may only use the sandbox's own config in local sandbox (a checkout's sgconfig can load native code).`,
                                stderr: '',
                                exitCode: 1,
                            };
                        }
                        validated.push({ program, args: configArgs });
                        continue;
                    }

                    validated.push({ program, args });
                }

                // Defense in depth for the disclosure vector: a whitelisted
                // reader still follows symlinks, so a symlink committed in the
                // repo (or a path reached through a symlinked directory) would
                // let `cat`/`head`/… escape the clone. Mirror `read`: for every
                // argument that resolves to an existing path, refuse anything
                // whose real path leaves the repo. Non-path args (grep
                // patterns, flag values) don't exist on disk and are skipped.
                const repoRealForArgs = await realpath(repoDir);
                for (const { args } of validated) {
                    for (const arg of args.flatMap(argumentPaths)) {
                        // Check EVERY argument, including `-`-prefixed ones: a
                        // committed symlink can be named `-foo` and read with
                        // `cat -- -foo`, and skipping dashes here let it escape
                        // the clone. A genuine flag (`-n`, `--color`) simply does
                        // not exist on disk, so realpath throws and it is skipped
                        // by the catch below — only a real path is ever checked.
                        let real: string;
                        try {
                            real = await realpath(join(repoDir, arg));
                        } catch {
                            continue; // not a real path → a pattern/flag value
                        }
                        if (!this.isPathInside(repoRealForArgs, real)) {
                            return {
                                stdout: `Argument "${arg}" resolves outside the repository (symlink escape) and is not allowed.`,
                                stderr: '',
                                exitCode: 1,
                            };
                        }
                        // realpath resolves symlinks but not hard links: a hard
                        // link inside the clone to an outside file has an
                        // in-repo path yet shares the outside inode, so cat/grep
                        // would still read it. A fresh git clone never creates
                        // extra links, so a regular file with nlink > 1 is an
                        // injected hard-link escape — refuse it. Directories
                        // legitimately have nlink > 1, so this is files only.
                        const st = await lstat(real);
                        if (st.isFile() && st.nlink > 1) {
                            return {
                                stdout: `Argument "${arg}" is a hard link that escapes the repository and is not allowed.`,
                                stderr: '',
                                exitCode: 1,
                            };
                        }
                    }
                }

                if (validated.length === 1) {
                    try {
                        const pending = execFileAsync(
                            validated[0].program,
                            validated[0].args,
                            {
                                cwd: repoDir,
                                timeout: CMD_TIMEOUT_MS,
                                maxBuffer: MAX_BUFFER,
                                env: sandboxCommandEnv(),
                            },
                        );
                        // No input, as for the first stage of a pipeline: a
                        // command that falls back to stdin (a bare `cat`,
                        // busybox grep without a path) would otherwise wait
                        // for it until the timeout and read as "no output".
                        pending.child.stdin?.end();
                        const { stdout, stderr } = await pending;
                        return {
                            stdout,
                            stderr: stderr || '',
                            exitCode: 0,
                        };
                    } catch (error: any) {
                        return {
                            stdout: error.stdout || '',
                            stderr: error.stderr || '',
                            exitCode: error.code ?? 1,
                        };
                    }
                }

                return await new Promise((resolve) => {
                    const children = validated.map(({ program, args }, idx) =>
                        spawn(program, args, {
                            cwd: repoDir,
                            env: sandboxCommandEnv(),
                            stdio: [
                                idx === 0 ? 'ignore' : 'pipe',
                                'pipe',
                                'pipe',
                            ],
                        }),
                    );

                    let stdoutBuf = '';
                    let stderrBuf = '';
                    let totalSize = 0;
                    let bufferExceeded = false;
                    // Capture stdout and stderr into separate buffers, capping
                    // their COMBINED size so a runaway process can't exhaust
                    // memory. Only the last stage's stdout is the pipeline
                    // output; every stage's stderr is kept separate.
                    const collect =
                        (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
                            if (bufferExceeded) return;
                            totalSize += chunk.length;
                            if (totalSize > MAX_BUFFER) {
                                bufferExceeded = true;
                                stdoutBuf += '\n[output truncated]';
                                return;
                            }
                            if (stream === 'stdout') {
                                stdoutBuf += chunk.toString('utf8');
                            } else {
                                stderrBuf += chunk.toString('utf8');
                            }
                        };

                    for (let i = 0; i < children.length; i++) {
                        const child = children[i];
                        const next = children[i + 1];
                        child.stderr?.on('data', collect('stderr'));
                        if (next) {
                            child.stdout?.pipe(next.stdin!);
                            child.stdout?.on('error', () => {});
                            next.stdin?.on('error', () => {});
                        } else {
                            child.stdout?.on('data', collect('stdout'));
                        }
                    }

                    const last = children[children.length - 1];
                    const timeout = setTimeout(() => {
                        for (const c of children) c.kill('SIGTERM');
                    }, CMD_TIMEOUT_MS);

                    last.on('close', (code) => {
                        clearTimeout(timeout);
                        resolve({
                            stdout: stdoutBuf,
                            stderr: stderrBuf,
                            exitCode: code ?? 0,
                        });
                    });

                    for (const c of children) {
                        c.on('error', (err) => {
                            // spawn failure (e.g. ENOENT) is diagnostic, not output
                            stderrBuf += `\n${err.message}`;
                        });
                    }
                });
            },
        };
    }

    private buildSandboxFileAccess(repoDir: string): {
        readFile: (path: string) => Promise<string>;
        writeFile: (path: string, content: string) => Promise<void>;
    } {
        return {
            readFile: async (path: string): Promise<string> => {
                const safePath = await this.resolveSafePath(repoDir, path);
                return readFile(safePath, 'utf-8');
            },
            writeFile: async (path: string, content: string): Promise<void> => {
                const safePath = await this.resolveSafeWritePath(repoDir, path);
                const dir = join(safePath, '..');
                await mkdir(dir, { recursive: true });

                // Re-validate after mkdir to shrink TOCTOU window.
                // A concurrent actor could swap a parent dir for a symlink
                // between resolveSafeWritePath and the actual write.
                const repoReal = await realpath(repoDir);
                const finalCheck = await realpath(dir);
                if (!this.isPathInside(repoReal, finalCheck)) {
                    throw new Error(
                        `Path escapes repo boundary after mkdir: ${path}`,
                    );
                }

                // Normalize the validated target to the REAL repo root before
                // the openat traversal. resolveSafeWritePath returns a repoDir-
                // prefixed path; when repoDir is reached through a symlink (e.g.
                // a symlinked temp mount), handing that mix to the helper makes
                // its relative(repoReal, …) guard see a leading `..` and reject a
                // legitimate write. finalCheck is the already-realpath'd parent,
                // so join it with the target filename to get a path under
                // repoReal (the final component stays un-resolved so O_NOFOLLOW
                // still refuses a symlinked target file).
                const safePathReal = join(finalCheck, basename(safePath));

                // Open the target refusing to follow a symlink at ANY path
                // component (not just the final one). On Linux this fully
                // closes the parent-dir-swap TOCTOU (#1532); elsewhere it is a
                // best-effort O_NOFOLLOW on the final component (see helper).
                const fd = await this.openRepoWriteHandle(
                    repoReal,
                    safePathReal,
                );
                try {
                    await fd.writeFile(content, 'utf-8');
                } finally {
                    await fd.close();
                }
            },
        };
    }

    /**
     * Apply a unified diff on top of the currently-checked-out commit. Used
     * in CLI mode so the agent sees the user's actual local working state.
     * `--3way` falls back to a 3-way merge using the blob SHAs embedded in
     * the diff when the line context drifts. Failures are non-fatal — we
     * log and proceed with the merge-base content rather than aborting the
     * review.
     */
    private async applyLocalDiff(
        repoDir: string,
        unifiedDiff: string,
    ): Promise<void> {
        // Outside the checkout: the write must land at the path named, and
        // a path inside the checkout may itself be a symlink.
        let patchDir: string;
        let patchPath: string;
        try {
            patchDir = await mkdtemp(join(tmpdir(), 'kodus-cli-patch-'));
            patchPath = join(patchDir, 'local.patch');
            await writeFile(patchPath, unifiedDiff, {
                encoding: 'utf-8',
                flag: 'wx',
            });
        } catch (error) {
            this.logger.warn({
                message:
                    'Failed to write CLI diff to sandbox; agent will review merge-base only',
                context: LocalSandboxService.name,
                error,
            });
            return;
        }

        try {
            await this.applyPatchFile(repoDir, patchPath);
        } finally {
            await rm(patchDir, { recursive: true, force: true }).catch(
                () => undefined,
            );
        }
    }

    private async applyPatchFile(
        repoDir: string,
        patchPath: string,
    ): Promise<void> {
        // Configure dummy identity so `--3way` can write merge commits if
        // it needs to.
        try {
            await execFileAsync(
                'git',
                [
                    '-C',
                    repoDir,
                    'config',
                    'user.email',
                    'kodus-cli@kodus.local',
                ],
                { timeout: 5_000, env: sandboxEnv() },
            );
            await execFileAsync(
                'git',
                ['-C', repoDir, 'config', 'user.name', 'Kodus CLI'],
                { timeout: 5_000, env: sandboxEnv() },
            );
        } catch {
            // ignore — `git apply` may still work without identity
        }

        try {
            await execFileAsync(
                'git',
                [
                    '-C',
                    repoDir,
                    'apply',
                    '--3way',
                    '--whitespace=nowarn',
                    patchPath,
                ],
                { timeout: CLONE_TIMEOUT_MS, env: sandboxEnv() },
            );
            this.logger.log({
                message: 'CLI diff applied successfully on top of merge-base',
                context: LocalSandboxService.name,
            });
            return;
        } catch (error: any) {
            this.logger.warn({
                message: `git apply --3way failed (${error.code ?? 'unknown'}), retrying with --reject`,
                context: LocalSandboxService.name,
                metadata: {
                    stderr: (error.stderr ?? '').slice(0, 500),
                },
            });
        }

        // Fallback: --reject leaves .rej files for hunks that didn't apply
        // but writes the ones that did. Not great, but better than the
        // self-contained mode.
        try {
            await execFileAsync(
                'git',
                [
                    '-C',
                    repoDir,
                    'apply',
                    '--whitespace=fix',
                    '--reject',
                    patchPath,
                ],
                { timeout: CLONE_TIMEOUT_MS, env: sandboxEnv() },
            );
        } catch (error: any) {
            this.logger.warn({
                message:
                    'CLI diff fallback apply also failed; agent will see merge-base content',
                context: LocalSandboxService.name,
                metadata: {
                    stderr: (error.stderr ?? '').slice(0, 500),
                },
            });
        }
    }

    private neutralAstGrepConfigPath?: Promise<string>;

    /** A neutral sgconfig outside every checkout, written once. */
    private neutralAstGrepConfig(): Promise<string> {
        this.neutralAstGrepConfigPath ??= (async () => {
            const dir = await mkdtemp(join(tmpdir(), 'kodus-sg-'));
            const path = join(dir, 'sgconfig.yml');
            await writeFile(path, NEUTRAL_AST_GREP_CONFIG, 'utf-8');
            return path;
        })();
        return this.neutralAstGrepConfigPath;
    }

    /**
     * The arguments an ast-grep run may go on with: a config it names must be
     * a file of the checkout holding exactly the neutral config; with none
     * named, the sandbox's neutral config is added so ast-grep does not read
     * the checkout's own. Null refuses the command.
     */
    private async astGrepArgs(
        repoDir: string,
        args: string[],
    ): Promise<string[] | null> {
        const named = astGrepConfigArgs(args);
        if (!named) return null;
        if (named.length) {
            const repoReal = await realpath(repoDir);
            for (const config of named) {
                if (namesOutsidePath(config)) return null;
                try {
                    const real = await realpath(join(repoDir, config));
                    if (!this.isPathInside(repoReal, real)) return null;
                    if (
                        (await readFile(real, 'utf-8')) !==
                        NEUTRAL_AST_GREP_CONFIG
                    ) {
                        return null;
                    }
                } catch {
                    return null;
                }
            }
            return args;
        }
        const config = `--config=${await this.neutralAstGrepConfig()}`;
        // ast-grep's form without a subcommand is `run` and refuses
        // `--config`, so that form is spelled out as `run`.
        if (!AST_GREP_SUBCOMMANDS.has(args[0])) {
            return ['run', config, ...args];
        }
        return [args[0], config, ...args.slice(1)];
    }

    /**
     * Whether `child` is `root` itself or nested under it, decided with
     * `path.relative` instead of a `startsWith(root + '/')` string prefix.
     *
     * The prefix form hard-codes the POSIX `/` separator: on Windows (where
     * `path` and `fs.realpath` yield `\`) it would never match, silently
     * treating every in-repo path as an escape — which in the write path
     * made the parent-symlink loop `break` early and skip its checks. The
     * `relative` form is separator-agnostic and also rejects a different
     * drive/root (where `relative` returns an absolute path).
     */
    private isPathInside(root: string, child: string): boolean {
        const rel = relative(root, child);
        return rel === '' || !escapesRoot(rel);
    }

    /**
     * Open `safePath` for writing while refusing to traverse a symlink at ANY
     * path component — closing the parent-dir-swap TOCTOU (#1532) that a plain
     * `open(path, O_NOFOLLOW)` leaves open (O_NOFOLLOW guards only the FINAL
     * component; an intermediate directory swapped for a symlink after
     * validation is still followed).
     *
     * Linux: emulate `openat(2)`. Anchor a descriptor on the trusted, already
     * realpath'd repo root, then descend one component at a time via
     * `/proc/self/fd/<fd>/<component>` opened with `O_NOFOLLOW`. Because each
     * hop resolves relative to the held directory fd (a stable inode) and
     * refuses to follow a symlink, a component swapped for a symlink after
     * validation fails with `ELOOP` instead of redirecting the write outside
     * the repo. `caller` must have created the parent dirs already.
     *
     * Non-Linux (dev macOS/Windows only — every real deployment runs the local
     * sandbox on self-hosted Docker/Linux): there is no `/proc/self/fd`, so we
     * fall back to a direct `open` with `O_NOFOLLOW` on the final component
     * plus the post-mkdir realpath re-check the caller already performed. This
     * is best-effort; a native `openat` addon would be needed to close it on
     * those platforms (out of scope — see #1532).
     */
    private async openRepoWriteHandle(
        repoReal: string,
        safePath: string,
    ): Promise<FileHandle> {
        const writeFlags =
            fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_TRUNC |
            fsConstants.O_NOFOLLOW;

        if (process.platform !== 'linux') {
            return open(safePath, writeFlags, 0o644);
        }

        const rel = relative(repoReal, safePath);
        // safePath was validated to live inside repoReal, so `rel` never
        // escapes; guard defensively anyway.
        if (rel === '' || escapesRoot(rel)) {
            throw new Error(`Path escapes repo boundary: ${safePath}`);
        }
        const parts = rel.split(sep).filter((p) => p.length > 0);
        const fileName = parts.pop();
        if (!fileName) {
            throw new Error(`Invalid write path: ${safePath}`);
        }

        // Trust anchor: repoReal is the realpath of the sandbox root we own, so
        // it is canonical (not a symlink).
        let dirFd = await open(
            repoReal,
            fsConstants.O_RDONLY |
                fsConstants.O_DIRECTORY |
                fsConstants.O_NOFOLLOW,
        );
        try {
            for (const part of parts) {
                // openat(dirFd, part): resolve `part` inside the held dir fd
                // WITHOUT following a symlink — a swapped-in symlink → ELOOP.
                const nextFd = await open(
                    `/proc/self/fd/${dirFd.fd}/${part}`,
                    fsConstants.O_RDONLY |
                        fsConstants.O_DIRECTORY |
                        fsConstants.O_NOFOLLOW,
                );
                await dirFd.close();
                dirFd = nextFd;
            }
            // Create/open the file relative to the validated parent fd, again
            // refusing to follow a symlink for the final component.
            return await open(
                `/proc/self/fd/${dirFd.fd}/${fileName}`,
                writeFlags,
                0o644,
            );
        } finally {
            // The returned file handle is independent of this parent dir fd.
            await dirFd.close();
        }
    }

    private validatePath(path: string, repoDir?: string): void {
        // Check for a ".." segment FIRST, before any absolute-path logic,
        // so paths like /repo/../../../etc/passwd are always rejected.
        if (hasParentDirSegment(path)) {
            throw new Error('Path traversal using ".." is not allowed');
        }
        // `isAbsolute` (not `startsWith('/')`) so a Windows absolute path like
        // `C:\repo\x` is recognized as absolute instead of being treated as a
        // relative segment and joined onto repoDir.
        if (isAbsolute(path)) {
            if (repoDir && this.isPathInside(repoDir, path)) {
                // Absolute path under repoDir — OK, will be validated by
                // the realpath check in resolveSafePath / resolveSafeWritePath.
                return;
            }
            throw new Error('Absolute paths are not allowed');
        }
    }

    /**
     * Resolve a relative path within the repo, ensuring the real path
     * stays inside repoDir (prevents symlink escapes).
     */
    private async resolveSafePath(
        repoDir: string,
        path: string,
    ): Promise<string> {
        this.validatePath(path, repoDir);
        const candidate = isAbsolute(path) ? path : join(repoDir, path);

        // Check if the target itself is a symlink before resolving
        const stat = await lstat(candidate);
        if (stat.isSymbolicLink()) {
            throw new Error(`Symlink detected, refusing to follow: ${path}`);
        }

        // Resolve to real path and verify it's still under repoDir
        const real = await realpath(candidate);
        const repoReal = await realpath(repoDir);
        if (!this.isPathInside(repoReal, real)) {
            throw new Error(`Path escapes repo boundary: ${path}`);
        }

        return candidate;
    }

    /**
     * Resolve a relative write path within the repo. The target file may not
     * exist yet, so we cannot rely on lstat/realpath of the target itself;
     * instead we validate every existing parent directory is a real directory
     * under the repo root and reject any symlink in the path or target.
     */
    private async resolveSafeWritePath(
        repoDir: string,
        path: string,
    ): Promise<string> {
        this.validatePath(path, repoDir);
        const repoReal = await realpath(repoDir);
        const candidate = isAbsolute(path) ? path : join(repoDir, path);

        try {
            const targetStat = await lstat(candidate);
            if (targetStat.isSymbolicLink()) {
                throw new Error(
                    `Symlink detected, refusing to write through: ${path}`,
                );
            }
        } catch (error: unknown) {
            const isEnoent =
                typeof error === 'object' &&
                error !== null &&
                'code' in error &&
                (error as { code: string }).code === 'ENOENT';
            if (!isEnoent) {
                throw error;
            }
        }

        let current = candidate;
        while (true) {
            const parent = join(current, '..');
            // Stop once the parent reaches (or passes) repoDir: repoDir is the
            // trusted root, already realpath-verified as repoReal. `!== repoDir`
            // via the empty `relative` result keeps the pre-existing behavior
            // of not re-validating repoDir itself.
            const parentRel = relative(repoDir, parent);
            const parentStrictlyInside =
                parentRel !== '' && !escapesRoot(parentRel);
            if (parent === current || !parentStrictlyInside) {
                break;
            }
            try {
                const stat = await lstat(parent);
                if (stat.isSymbolicLink()) {
                    throw new Error(
                        `Symlinked parent directory detected: ${path}`,
                    );
                }
                if (!stat.isDirectory()) {
                    throw new Error(`Non-directory parent in path: ${path}`);
                }
                const parentReal = await realpath(parent);
                if (!this.isPathInside(repoReal, parentReal)) {
                    throw new Error(`Path escapes repo boundary: ${path}`);
                }
                break;
            } catch (error: unknown) {
                const isEnoent =
                    typeof error === 'object' &&
                    error !== null &&
                    'code' in error &&
                    (error as { code: string }).code === 'ENOENT';
                if (isEnoent) {
                    current = parent;
                    continue;
                }
                throw error;
            }
        }

        return candidate;
    }

    private buildAuthHeader(
        platform: PlatformType,
        token: string,
        username?: string,
    ): string {
        return buildGitAuthHeader(platform, token, username);
    }

    private getPrRefspec(
        platform: PlatformType,
        prNumber: number,
        cloneUrl: string,
        branch: string,
    ): string {
        switch (platform) {
            case PlatformType.GITHUB:
                return `refs/pull/${prNumber}/head`;
            case PlatformType.GITLAB:
                return `refs/merge-requests/${prNumber}/head`;
            case PlatformType.BITBUCKET: {
                const isCloud = /(^|\/\/|\.)bitbucket\.org(\/|$)/i.test(
                    cloneUrl,
                );
                return isCloud
                    ? `refs/heads/${branch}`
                    : `refs/pull-requests/${prNumber}/from`;
            }
            case PlatformType.AZURE_REPOS:
                return `refs/pull/${prNumber}/merge`;
            default:
                return `refs/pull/${prNumber}/head`;
        }
    }
}
