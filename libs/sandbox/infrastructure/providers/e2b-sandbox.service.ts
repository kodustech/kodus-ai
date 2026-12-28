import {
    repositoryGrepArgs,
    type RepositoryGrepOptions,
} from '@libs/common/utils/repository-grep';
import { createLogger, SimpleLogger } from '@libs/core/log/logger';
import { PlatformType } from '@libs/core/domain/enums';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CommandExitError, Sandbox, type CommandHandle } from 'e2b';
import {
    cutAt,
    MAX_TOOL_SCAN_CHARS,
} from '@libs/common/utils/tool-output/scan-prefix';

import {
    CreateSandboxParams,
    ISandboxProvider,
    SandboxInstance,
    SandboxRunOptions,
    SandboxRunResult,
    sandboxSetupDetails,
    toBranchName,
} from '@libs/sandbox/domain/contracts/sandbox.provider';
import {
    buildDropReviewUserPrivilegesScript,
    confirmsPrivilegesDropped,
    DROP_PRIVILEGES_TIMEOUT_MS,
    ROOT_ONLY_DIR,
    SS_LOCAL_CONFIG_FILE,
} from '@libs/sandbox/infrastructure/providers/review-user-privileges';
import { RemoteCommands } from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';
import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import {
    commitIdObjectFormat,
    objectFormatInitArgs,
    refusedObjectFormat,
    type GitObjectFormat,
} from './git-object-format';
import { hasParentDirSegment } from './path-segments';
import {
    FirewallReason,
    FixedEgressIpUnavailableError,
} from '@libs/sandbox/domain/egress-plan';
import { readWithinRootCommand } from './read-within-root';
import type {
    EgressRoute,
    EgressRouteWhy,
    FixedIpFallback,
    FixedIpReason,
    ISandboxEgressPolicy,
} from '@libs/sandbox/infrastructure/services/sandbox-egress-policy.service';
import {
    fetchSubmodules,
    isContainedRelativePath,
    scopedAuthHeaderConfigKey,
    SubmoduleGitHost,
} from '@libs/sandbox/infrastructure/providers/submodule-fetch';

// 35 minutes — aligned with the lease lifecycle ceiling.
// Lease docs expire at DEFAULT_LEASE_TTL_MS (30 min) and the reaper cron
// runs every 5 min, so a sandbox is always explicitly killed by the reaper
// within ≤35 min of creation regardless of E2B's own timeout. Setting
// `timeoutMs` higher than that is dead weight. With `onTimeout: 'pause'`
// + `autoResume: true`, hitting 35 min just pauses the sandbox — the
// reaper then issues `Sandbox.kill` on the next cron tick.
// E2B bills by live-minute, not by this ceiling — the pipeline's
// onPipelineFinish observer calls sandbox.cleanup() on every exit path,
// so this is a safety ceiling, not a cost floor.
const SANDBOX_TIMEOUT_MS = 35 * 60 * 1000;

// Every sandbox is tagged with the deployment that created it, so the orphan
// sweep (SandboxLeaseReaperService) only ever kills its own: environments can
// share one E2B key (dev and prod do), and a sweep only sees its own Mongo.
export const E2B_DEPLOYMENT_METADATA_KEY = 'deployment';
export function e2bDeploymentTag(apiNodeEnv: string | undefined): string {
    return apiNodeEnv || 'unknown';
}
const REPO_DIR = '/home/user/repo';

// The template's transparent proxy: OUTPUT jumps to the SHADOWSOCKS chain
// (e2b-sandbox/iptables-rules.sh). A TCP RETURN at the top of OUTPUT skips
// that jump, which sends traffic direct.
const EGRESS_JUMP_CHECK =
    'iptables -t nat -C OUTPUT -p tcp -j SHADOWSOCKS 2>/dev/null';
const EGRESS_BYPASS_CHECK =
    'iptables -t nat -C OUTPUT -p tcp -j RETURN 2>/dev/null';
/** The policy's reasons, plus what only the sandbox can know: no template
 * (it boots without the proxy rules), the policy threw, or the sandbox
 * could not be taken off the proxy. */
type SandboxRouteWhy =
    EgressRouteWhy | 'no_template' | 'policy_failed' | 'bypass_failed';

// How long a direct sandbox waits for the Git host to accept a connection.
const EGRESS_REACH_TIMEOUT_S = 10;

/** Why a direct clone failed, read from git's own words. */
export function fixedIpReasonFrom(error: unknown): FixedIpReason {
    const text =
        error instanceof CommandExitError
            ? `${error.stderr}\n${error.stdout}`
            : error instanceof Error
              ? error.message
              : String(error);
    if (/IP allow ?list/i.test(text)) return 'ip_allow_list';
    if (/returned error: 403|\b403 Forbidden/i.test(text)) return 'forbidden';
    if (
        /Failed to connect|Connection (refused|timed out)|Could not resolve host|Operation timed out|Network is unreachable/i.test(
            text,
        )
    ) {
        return 'unreachable';
    }
    return 'other';
}

/**
 * Whether a failed direct clone reads like a host that only accepts Kodus's
 * IP: git says the IP allow list refused it, or the connection itself never
 * got through. A name lookup that failed, a 403 without the allow list (a
 * token without repository access, a rate limit) or anything else is a
 * different problem, and a team that cannot fall back gets git's own error.
 */
export function firewallReasonFrom(
    reason: FixedIpReason,
    error: unknown,
): FirewallReason | undefined {
    if (reason === 'ip_allow_list') return 'ip_allow_list';
    if (reason !== 'unreachable') return undefined;
    const text =
        error instanceof CommandExitError
            ? `${error.stderr}\n${error.stdout}`
            : error instanceof Error
              ? error.message
              : error === undefined
                ? ''
                : String(error);
    return /Could not resolve host/i.test(text) ? undefined : 'unreachable';
}

/**
 * The E2B timeout a `Sandbox.connect` sets. Sent explicitly: e2b >= 2.51 no
 * longer presets 5 minutes on connect and leaves the value to the API's
 * default instead.
 */
export const E2B_CONNECT_TIMEOUT_MS = 300_000;

const TIMEOUTS = {
    // Shallow `git fetch` of the PR head / base branch. Kept at 5 min: the
    // largest repositories need it on a healthy path, and lowering it would
    // review them without a sandbox on every PR. Fail-fast on a degraded
    // proxy comes from not retrying a timeout and from the breaker
    // (SandboxLeaseManager), not from a shorter fetch.
    CLONE_MS: 300_000,
    // Re-syncing a reused sandbox's checkout to the new head. Kept at 5 min:
    // a timeout here is not a fallback but a review on the stale checkout
    // (#1313), so this path trades latency for correctness.
    SYNC_MS: 300_000,
    // apt-get on sandboxes created without the pre-built template.
    INSTALL_MS: 300_000,
    PROXY_DAEMON_MS: 10_000,
    PROXY_CONFIG_MS: 5_000,
    VERIFY_MS: 10_000,
    // Submodule fetch is best-effort and must never hold a review hostage:
    // a repo with several large submodules gets 2 min, then the review
    // proceeds with whatever was populated (the rest report themselves as
    // uninitialized to the agent).
    SUBMODULES_MS: 120_000,
    COMMAND_LONG_MS: 30_000,
    COMMAND_SHORT_MS: 10_000,
};

/**
 * Most stdout characters `exec` keeps; the command is stopped past it.
 *
 * E2B buffers a command's whole stdout in the worker before `run` returns,
 * and nothing downstream reads more than MAX_TOOL_SCAN_CHARS of it. A
 * conversation `exec` of a `git log -p` over JSON fixtures printed 424 MB
 * twice (Nov 2026): the worker held the string, then froze 125 s filtering
 * it. Twice the scan limit, so a reader still sees that more was printed.
 * The local provider caps the same output at 5 MB.
 */
export const MAX_EXEC_OUTPUT_CHARS = 2 * MAX_TOOL_SCAN_CHARS;

/** Shortens `text` to at most `max` characters, at a line end when it can. */
function headOf(text: string, max: number): string {
    if (!text || text.length <= max) return text;
    const head = cutAt(text, max);
    const lastLine = head.lastIndexOf('\n');
    return lastLine > 0 ? head.slice(0, lastLine) : head;
}

/**
 * A leading inline assignment and its value: `NAME=v`, `NAME+=v` or
 * `ARR[0]=v`, the value plain, quoted, escaped, `$(…)`, `${…}` or `` `…` ``
 * (#2744), or `$'…'`. A quoted string inside `"$(…)"`, `` "`…`" ``, `$(…)`
 * or `${…}` is read whole: bash keeps its spaces in the value (#2805
 * review). A space inside `${…}` is part of the value, so a bare `{` or `[`
 * (an unclosed `${`, a `$[…]`) ends it: what follows starts with one and is
 * logged as no program. `\$(?!\()` keeps an unclosed quote followed by many
 * `$(a)` linear.
 */
const INLINE_ASSIGNMENT =
    /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]\s]*\])?\+?=(?:\$'(?:[^'\\]|\\.)*'|"(?:[^"\\$`]|\\.|\$\((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^()"']|\([^()]*\))*\)|`(?:[^`\\]|\\.)*`|\$(?!\())*"|'[^']*'|`(?:[^`\\]|\\.)*`|\$\((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^()"']|\([^()]*\))*\)|\$\{(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^{}"']|\{[^{}]*\})*\}|\\.|[^\s;|&<>()'"`\\{[])*\s*/;
/** `env` and its flags, when a command follows; `-u` and `-C` take a word. */
const ENV_PREFIX = /^env(?:\s+(?:-[uC]\s*[^\s-]\S*|-[A-Za-z-]+))*\s+/;
/** What a program's name looks like: a word or a path, nothing a value
 *  could carry (`=`, a quote, a backtick, `$`, a backslash). */
const PLAIN_PROGRAM = /^[A-Za-z0-9_./][A-Za-z0-9_./+-]*$/;

/**
 * The program a shell command runs, without its arguments. Inline
 * assignments (`API_TOKEN=… seq`, `env -i TOKEN=… cat`) come first and carry
 * their values, so they are skipped, never returned (#2744). Whatever is left
 * is logged only when it reads as a program's name: an assignment form this
 * does not parse, or a value the shell would have split, logs no program
 * rather than a piece of it (QA of #2787: `+=`, `ARR[0]=`, a backtick).
 */
function programOf(command: string): string {
    let rest = command.trim();
    for (;;) {
        const prefix = INLINE_ASSIGNMENT.exec(rest) ?? ENV_PREFIX.exec(rest);
        if (!prefix) break;
        rest = rest.slice(prefix[0].length);
    }
    const program = rest.split(/[\s;|&<>()]+/)[0] ?? '';
    return PLAIN_PROGRAM.test(program) ? program.slice(0, 40) : '';
}

export interface BuildE2BRemoteCommandsOptions {
    /** Logger for the [SANDBOX-READ] empty-read warning (optional). */
    logger?: SimpleLogger;
    /** `context` field on the warning (e.g. the calling service name). */
    logContext?: string;
    /** Extra structured metadata merged into the warning (e.g. { prKey }). */
    logMetadata?: Record<string, unknown>;
}

/**
 * Resolve a repo-relative path against REPO_DIR, rejecting absolute paths and
 * '..' traversal. Shared by every RemoteCommands implementation so the
 * path-isolation contract cannot silently diverge.
 */
function resolveRepoPath(path: string, root: string = REPO_DIR): string {
    if (path.startsWith('/')) {
        throw new Error('Absolute paths are not allowed');
    }
    if (hasParentDirSegment(path)) {
        throw new Error('Path traversal using ".." is not allowed');
    }
    return `${root}/${path}`;
}

/** Linked repositories are cloned next to the PR's (resolve-linked-repositories). */
const LINKED_DIR = '/home/user/_linked';

function readRoot(root: string | undefined): string {
    if (root === undefined || root === REPO_DIR) return REPO_DIR;
    if (
        root.startsWith(`${LINKED_DIR}/`) &&
        !hasParentDirSegment(root) &&
        root.length > LINKED_DIR.length + 1
    ) {
        return root;
    }
    throw new Error(`Not a repository root of this sandbox: ${root}`);
}

/**
 * Build the read-only RemoteCommands (grep/read/listDir/exec) backed by an E2B
 * sandbox. SINGLE SOURCE OF TRUTH: used by BOTH E2BSandboxService (creator) and
 * SandboxLeaseManager (reconnect/joiner) so the two paths cannot drift — an
 * earlier inline duplicate in the reconnect path ran commands from the wrong
 * CWD and swallowed errors, silently blinding reconnected review passes.
 *
 * All relative paths resolve against REPO_DIR (the repo lives at
 * /home/user/repo, NOT the sandbox CWD /home/user). Errors surface instead of
 * being swallowed, and empty reads emit a [SANDBOX-READ] warning.
 */
export function buildE2BRemoteCommands(
    sandbox: Sandbox,
    opts: BuildE2BRemoteCommandsOptions = {},
): RemoteCommands {
    const { logger, logContext, logMetadata } = opts;

    // E2B's commands.run THROWS a CommandExitError on any non-zero exit. Normalize
    // it back to a result so read-only tools can inspect exitCode/stderr instead
    // of treating "no matches" (rg exit 1) or a missing file as a broken tool.
    const runCmd = async (
        cmd: string,
        runOpts?: { timeoutMs?: number },
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
        try {
            return await sandbox.commands.run(cmd, runOpts);
        } catch (err) {
            if (err instanceof CommandExitError) {
                return {
                    stdout: err.stdout,
                    stderr: err.stderr,
                    exitCode: err.exitCode,
                };
            }
            throw err;
        }
    };

    // `exec` runs whatever the agent asked for, so its output has no natural
    // bound: count stdout as it streams and stop the command past the cap,
    // instead of letting E2B buffer all of it.
    const runCapped = async (
        cmd: string,
        timeoutMs: number,
        maxChars: number,
    ): Promise<{
        stdout: string;
        stderr: string;
        exitCode: number;
        stopped: boolean;
    }> => {
        // stdout and stderr together: a command can flood either one.
        let seen = 0;
        let stopped = false;
        const count = (data: string) => {
            seen += data.length;
            if (!stopped && seen > maxChars) {
                stopped = true;
                // Before `run` returns there is no handle yet: the check
                // right after it stops the command then.
                stop();
            }
        };
        // Filled once `run` returns; onStdout can fire before that.
        const started: { handle?: CommandHandle } = {};
        // `kill()` ends the process, not the stream: E2B keeps appending the
        // output already produced to the handle, and `wait()` settles only
        // when the stream ends (30 s and 30 MB on a real sandbox).
        // `disconnect()` drops the stream, so `wait()` rejects at once and the
        // stopped branch below returns the head.
        const stop = () => {
            const handle = started.handle;
            if (!handle) return;
            void handle.kill().catch(() => undefined);
            void handle.disconnect().catch(() => undefined);
        };
        const handle = await sandbox.commands.run(cmd, {
            background: true,
            timeoutMs,
            onStdout: count,
            onStderr: count,
        });
        started.handle = handle;
        if (stopped) stop();
        try {
            const res = await handle.wait();
            return {
                stdout: headOf(res.stdout, maxChars),
                stderr: headOf(res.stderr, maxChars),
                exitCode: res.exitCode,
                stopped,
            };
        } catch (err) {
            if (err instanceof CommandExitError) {
                return {
                    stdout: headOf(err.stdout, maxChars),
                    stderr: headOf(err.stderr, maxChars),
                    exitCode: err.exitCode,
                    stopped,
                };
            }
            // A killed command can end its stream with an error instead of
            // an exit code; what it printed before is still the answer.
            if (stopped) {
                return {
                    stdout: headOf(handle.stdout, maxChars),
                    stderr: headOf(handle.stderr, maxChars),
                    exitCode: handle.exitCode ?? -1,
                    stopped,
                };
            }
            throw err;
        }
    };

    return {
        grep: async (
            pattern: string,
            path: string,
            glob?: string,
            options?: RepositoryGrepOptions,
        ): Promise<string> => {
            // Validate path (throws on '..' / absolute). rg then runs the ORIGINAL
            // relative path inside REPO_DIR via `cd`, so only the throw is used.
            resolveRepoPath(path);
            const globArg = glob
                ? ` --glob '${glob.replace(/'/g, "'\\''")}'`
                : '';
            const scanArgs = repositoryGrepArgs(options)
                .map((arg) => `'${arg.replace(/'/g, "'\\''")}'`)
                .join(' ');
            const escapedPattern = pattern.replace(/'/g, "'\\''");
            const safeRelativePath = path.replace(/'/g, "'\\''");
            const result = await runCmd(
                // `-e` and `--`: a pattern or path starting with "-" is never
                // read as an rg flag (`--pre` would run a command).
                `cd ${REPO_DIR} && rg --no-heading -n${globArg}${scanArgs ? ` ${scanArgs}` : ''} -e '${escapedPattern}' -- '${safeRelativePath}'`,
                { timeoutMs: TIMEOUTS.COMMAND_LONG_MS },
            );
            // rg exit 1 = "no matches" (valid); exit >= 2 with stderr = real error.
            if (!result.stdout && result.exitCode >= 2 && result.stderr) {
                return `Error: ${result.stderr}`;
            }
            if (!result.stdout) {
                return 'No matches found.';
            }
            return result.stdout;
        },

        read: async (
            path: string,
            start: number,
            end: number,
            root?: string,
        ): Promise<string> => {
            // GNU sed rejects address 0, so start=end=0 means "whole file"
            // (cat). Neither follows a symlink the repository commits.
            const base = readRoot(root);
            const cmd = readWithinRootCommand(
                resolveRepoPath(path, base),
                base,
                start,
                end,
            );
            const result = await runCmd(cmd, {
                timeoutMs: TIMEOUTS.COMMAND_SHORT_MS,
            });
            if (!result.stdout) {
                logger?.warn({
                    message: `[SANDBOX-READ] Empty result for ${path}: exitCode=${result.exitCode} stderr=${(result.stderr || '').substring(0, 200)} cmd=${cmd}`,
                    context: logContext,
                    metadata: {
                        ...logMetadata,
                        path,
                        exitCode: result.exitCode,
                        stderr: (result.stderr || '').substring(0, 200),
                    },
                });
            }
            // THROW (not return a string) when the read failed — empty stdout +
            // stderr means "No such file" / permission denied. Returning the error
            // as content bypassed the readFile tool's catch block.
            if (!result.stdout && result.stderr) {
                throw new Error(result.stderr.trim());
            }
            return result.stdout;
        },

        listDir: async (path: string, maxDepth: number): Promise<string> => {
            // Same shape as `grep` above, deliberately: validate, then `cd` into
            // REPO_DIR and pass the ORIGINAL RELATIVE path, so the listing comes
            // back relative to the repo root.
            //
            // This used to run `find` on the ABSOLUTE path with no `cd`, which
            // made the listing absolute ("/home/user/repo/./README") while every
            // caller compares against a repo-relative path. `RepoLookup.exists`
            // does exactly that comparison, so it answered false for EVERY file,
            // including files it had just read — sibling-file retrieval then told
            // the judge a test was missing when it was there (issue #1826).
            resolveRepoPath(path);
            // A path starting with "-" is anchored so find reads it as a path.
            const safeRelativePath = (
                path.startsWith('-') ? `./${path}` : path
            ).replace(/'/g, "'\\''");
            // `find` exits 1 both for "that path is not there" and for
            // "I could not read it", so the exit code alone cannot separate a
            // real absence from a broken lookup — and `RepoLookup.exists` must
            // never confuse the two. The `[ -e ]` guard does separate them: a
            // missing path short-circuits with NO stderr, while anything find
            // itself complains about arrives WITH stderr.
            const result = await runCmd(
                `cd ${REPO_DIR} && [ -e '${safeRelativePath}' ] && find '${safeRelativePath}' -maxdepth ${maxDepth} -type f`,
                { timeoutMs: TIMEOUTS.COMMAND_LONG_MS },
            );
            if (!result.stdout && result.stderr) {
                return `Error: ${result.stderr}`;
            }
            return result.stdout;
        },

        exec: async (
            command: string,
        ): Promise<{
            stdout: string;
            stderr: string;
            exitCode: number;
            truncated?: boolean;
        }> => {
            const result = await runCapped(
                `cd ${REPO_DIR} && ${command}`,
                TIMEOUTS.COMMAND_LONG_MS,
                MAX_EXEC_OUTPUT_CHARS,
            );
            // stdout and stderr kept SEPARATE — merging let a subprocess error
            // masquerade as command output. Tools that want diagnostics use 2>&1.
            if (result.stopped) {
                logger?.warn({
                    message: `[SANDBOX-EXEC] command stopped after ${MAX_EXEC_OUTPUT_CHARS} output characters`,
                    context: logContext,
                    metadata: {
                        ...logMetadata,
                        // The program only: arguments can carry a token.
                        program: programOf(command),
                        maxChars: MAX_EXEC_OUTPUT_CHARS,
                    },
                });
            }
            return {
                stdout: result.stdout,
                stderr: result.stderr || '',
                exitCode: result.exitCode,
                ...(result.stopped ? { truncated: true } : {}),
            };
        },
    };
}

/** Standalone so `syncE2BSandboxRepo` (reconnect path) and the instance
 *  method (create path) can never drift — same reasoning as
 *  `buildE2BRemoteCommands` above. */
export function resolvePrRefspec(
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
            const isCloud = /(^|\/\/|\.)bitbucket\.org(\/|$)/i.test(cloneUrl);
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

function gitAuthEnvironment(cloneUrl: string, header: string) {
    const key = header && scopedAuthHeaderConfigKey(cloneUrl);
    return key
        ? {
              envs: {
                  GIT_CONFIG_COUNT: '2',
                  GIT_CONFIG_KEY_0: key,
                  GIT_CONFIG_VALUE_0: header,
                  GIT_CONFIG_KEY_1: 'core.hooksPath',
                  GIT_CONFIG_VALUE_1: '/dev/null',
              },
          }
        : {};
}

/** Standalone so it can be shared with `syncE2BSandboxRepo` — see
 *  `resolvePrRefspec` above for the same reasoning. */
function buildGitAuthHeader(
    platform: PlatformType,
    token: string,
    username?: string,
): string {
    switch (platform) {
        case PlatformType.GITHUB:
            return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
        case PlatformType.BITBUCKET: {
            const gitUsername = token.startsWith('ATATT')
                ? 'x-bitbucket-api-token-auth'
                : username;
            if (!gitUsername) {
                throw new Error(
                    'Bitbucket authentication requires a username (app password) or an Atlassian API token, but neither was provided.',
                );
            }
            return `Authorization: Basic ${Buffer.from(`${gitUsername}:${token}`).toString('base64')}`;
        }
        case PlatformType.GITLAB:
        case PlatformType.AZURE_REPOS:
            return `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString('base64')}`;
        default:
            return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    }
}

/**
 * Populate the submodules a repository declares, after the checkout.
 *
 * Standalone (like `resolvePrRefspec` / `buildGitAuthHeader` above) because
 * BOTH the create path and the reconnect path need it, and a submodule that is
 * populated on round 1 but not on round 2 is the stale-checkout bug in another
 * costume.
 *
 * Best-effort by contract: the GitHub App token may simply have no access to a
 * private submodule repository, and that must degrade to "the agent is told the
 * directory was never fetched" (#1939's marker), never to a failed review.
 *
 * Which submodules are eligible, and the scoping of the auth header, are
 * decided by `buildSubmoduleUpdatePlan` — shared with the local provider so the
 * two cannot drift.
 */
export async function fetchE2BSubmodules(
    sandbox: Sandbox,
    cloneUrl: string,
    authHeader: string | undefined,
    opts: {
        logger?: SimpleLogger;
        logContext?: string;
        /**
         * Which review this belongs to. Several reviews share one worker, so
         * without it the `[SUBMODULES]` lines of concurrent reviews are
         * indistinguishable in the log — which is exactly the question an
         * operator asks when one repository's submodules did not populate.
         */
        logMetadata?: Record<string, unknown>;
        /**
         * Ref of the pull request's base branch, e.g. `origin/main`. Without
         * it nothing is fetched — see `baseDeclaredDumpArgs`.
         */
        baseRef?: string;
    } = {},
): Promise<void> {
    const {
        logger,
        logContext = 'fetchE2BSubmodules',
        logMetadata = {},
        baseRef,
    } = opts;

    // Thin adapter: the ORDER, the retries, the time budget and the logging
    // all live in `fetchSubmodules`, shared with the local provider so the two
    // cannot drift. Only these three primitives differ between them.
    const host: SubmoduleGitHost = {
        readGitmodules: async () => {
            try {
                const read = await sandbox.commands.run(
                    `cat ${REPO_DIR}/.gitmodules`,
                    { timeoutMs: TIMEOUTS.VERIFY_MS },
                );
                return read.stdout || '';
            } catch {
                return null;
            }
        },
        git: async (args, runOpts) =>
            sandbox.commands.run(
                `cd ${REPO_DIR} && git ${args.map((a) => shSingleQuote(a)).join(' ')}`,
                {
                    timeoutMs: runOpts?.timeoutMs ?? TIMEOUTS.VERIFY_MS,
                    ...(runOpts?.env ? { envs: runOpts.env } : {}),
                },
            ),
        removeDir: async (relative) => {
            // `relative` is built from the submodule NAME in `.gitmodules`,
            // which the pull request author writes. `shSingleQuote` stops
            // shell injection but not `..`, and this is `rm -rf`. The shared
            // module rejects such a name, but the guard is repeated at the
            // one place that deletes.
            if (!isContainedRelativePath(relative)) {
                throw new Error(
                    `refusing to remove a path outside the checkout: ${relative}`,
                );
            }
            await sandbox.commands.run(
                `rm -rf ${shSingleQuote(`${REPO_DIR}/${relative}`)}`,
                { timeoutMs: TIMEOUTS.COMMAND_SHORT_MS },
            );
        },
    };

    await fetchSubmodules(host, {
        repoCloneUrl: cloneUrl,
        baseRef,
        authHeader,
        totalBudgetMs: TIMEOUTS.SUBMODULES_MS,
        stepTimeoutMs: TIMEOUTS.COMMAND_LONG_MS,
        logger,
        logContext,
        logMetadata,
    });
}

export interface SyncE2BSandboxRepoOptions {
    logger?: SimpleLogger;
    logContext?: string;
    timeoutMs?: number;
}

/**
 * Bring an EXISTING sandbox's repo checkout up to date with the CURRENT
 * commit before it is reused for a new review round (SandboxLeaseManager's
 * reconnect/joiner path — see `buildE2BRemoteCommands`'s docstring for why
 * that path gets single-source-of-truth helpers).
 *
 * Without this, a sandbox paused after round 1 and resumed for round 2 keeps
 * round 1's git checkout forever — `readFile`/`grep` inside the sandbox see
 * the OLD commit while the diff/PreviousReviewDecisions context correctly
 * describes the NEW one. Observed live: the agent read the pre-fix content
 * of an already-fixed file and "file not found" for a file introduced only
 * in the new commit, got confused by the contradiction, and silently
 * dropped both a duplicate and a genuinely new, unrelated finding — a
 * false negative unrelated to any prompt/memory logic, purely a stale
 * working tree (#1313 e2e validation, 2026-09-11).
 *
 * `git fetch` + `checkout -f FETCH_HEAD` intentionally discards anything the
 * previous round's agent may have left in the working tree — the ONLY
 * source of truth for round N's review is round N's commit.
 */
export async function syncE2BSandboxRepo(
    sandbox: Sandbox,
    params: CreateSandboxParams,
    opts: SyncE2BSandboxRepoOptions = {},
): Promise<void> {
    const {
        cloneUrl,
        authToken,
        authUsername,
        branch,
        prNumber,
        platform,
        checkoutSha,
    } = params;
    const { logger, logContext, timeoutMs = TIMEOUTS.SYNC_MS } = opts;

    // Same precedence as the create path (checkoutSha > PR refspec > branch
    // tip) — CLI-origin reviews set checkoutSha and leave prNumber undefined,
    // so without this a reused CLI sandbox synced to the branch tip instead
    // of the merge-base commit the diff was actually computed against.
    const refspec =
        checkoutSha != null
            ? checkoutSha
            : prNumber != null
              ? resolvePrRefspec(platform, prNumber, cloneUrl, branch)
              : `refs/heads/${branch}`;

    const hasAuth = !!authToken;
    const authHeader = hasAuth
        ? buildGitAuthHeader(platform, authToken, authUsername)
        : '';

    const safeCloneUrl = shSingleQuote(cloneUrl);
    const safeRefspec = shSingleQuote(refspec);

    // The create's depth: a depth-1 fetch marks the tip shallow and cuts off
    // the parent a graph incremental diffs against, even one already there.
    const depth = params.includeParentCommit ? 2 : 1;
    const fetchCmd = `git fetch --depth=${depth} -- ${safeCloneUrl} ${safeRefspec}`;

    // `git checkout -f` only overwrites TRACKED files — a file the previous
    // round's agent left in the working tree (scratch output, an untracked
    // file outside the new commit) survives and keeps confusing round N's
    // readFile/grep the same way the stale-checkout bug did. `git clean -fd`
    // makes the tree exactly the fetched commit.
    let result: { exitCode: number; stderr?: string };
    try {
        result = await sandbox.commands.run(
            [
                `cd ${REPO_DIR}`,
                fetchCmd,
                `git checkout -f FETCH_HEAD`,
                `git clean -fd`,
            ].join(' && '),
            {
                timeoutMs,
                ...gitAuthEnvironment(cloneUrl, authHeader),
            },
        );
    } catch (err) {
        // sandbox.commands.run THROWS a CommandExitError on any non-zero
        // exit (same as buildE2BRemoteCommands' runCmd above) — without this
        // normalization the exitCode !== 0 branch below is unreachable and a
        // real fetch/checkout failure escapes as an unhandled rejection.
        result =
            err instanceof CommandExitError
                ? { exitCode: err.exitCode, stderr: err.stderr }
                : {
                      exitCode: -1,
                      stderr: err instanceof Error ? err.message : String(err),
                  };
    }

    if (result.exitCode !== 0) {
        // Non-fatal: the reused sandbox falls back to its stale checkout
        // (same behavior as before this fix existed) rather than failing
        // the whole review over a sync hiccup.
        logger?.warn?.({
            message: `[DEBUG] syncE2BSandboxRepo: git sync failed (exit=${result.exitCode}), sandbox keeps its previous checkout`,
            context: logContext ?? 'syncE2BSandboxRepo',
            metadata: {
                exitCode: result.exitCode,
                stderr: result.stderr?.slice(0, 500),
                refspec,
            },
        });
        return;
    }

    // Round N's commit can move the submodule pointers, and `git clean -fd`
    // does not descend into submodule directories — so without this a reused
    // sandbox keeps round 1's submodule contents (or none at all) while the
    // diff describes round N.
    await fetchE2BSubmodules(
        sandbox,
        cloneUrl,
        hasAuth ? authHeader : undefined,
        {
            logger,
            logContext: logContext ?? 'syncE2BSandboxRepo',
            logMetadata: { prNumber },
            // Round N reuses the sandbox, so the base ref is whatever the
            // previous round fetched. Absent or stale, the shared module
            // fetches nothing and says so.
            // Normalized like the fetch above: a host that reports
            // `refs/heads/main` would otherwise produce
            // `origin/refs/heads/main`, which resolves to nothing, and the
            // submodule fetch would report "base ref is not in the sandbox"
            // on every reconnect.
            baseRef: params.baseBranch
                ? `origin/${toBranchName(params.baseBranch)}`
                : undefined,
        },
    );

    logger?.log?.({
        message: `[DEBUG] syncE2BSandboxRepo: synced reused sandbox to refspec=${refspec}`,
        context: logContext ?? 'syncE2BSandboxRepo',
        metadata: { refspec },
    });
}

/**
 * `SandboxInstance.run` on E2B, shared by the creator and the reconnect path.
 * `asRoot` uses E2B's own per-command user, so a privileged step never goes
 * through the review user (who has no sudo once the sandbox is set up).
 */
export async function runE2BCommand(
    sandbox: Sandbox,
    command: string,
    opts?: SandboxRunOptions,
): Promise<SandboxRunResult> {
    const result = await sandbox.commands.run(command, {
        timeoutMs: opts?.timeoutMs ?? TIMEOUTS.COMMAND_LONG_MS,
        ...(opts?.signal && { signal: opts.signal }),
        ...(opts?.envs && { envs: opts.envs }),
        ...(opts?.asRoot && { user: 'root' }),
    });
    return {
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        exitCode: result.exitCode,
    };
}

/**
 * Remove every root path from the review user (see review-user-privileges).
 * Never fails the sandbox: a sandbox where the drop did not succeed still
 * serves reviews, but is marked so that nothing holding credentials runs in
 * it.
 */
export async function dropE2BReviewUserPrivileges(
    sandbox: Sandbox,
    logger?: SimpleLogger,
    logContext = 'dropE2BReviewUserPrivileges',
): Promise<boolean> {
    let run: { exitCode: number; stdout?: string; stderr?: string };
    try {
        run = await runE2BCommand(
            sandbox,
            buildDropReviewUserPrivilegesScript(),
            { timeoutMs: DROP_PRIVILEGES_TIMEOUT_MS, asRoot: true },
        );
    } catch (err) {
        run =
            err instanceof CommandExitError
                ? {
                      exitCode: err.exitCode,
                      stdout: err.stdout,
                      stderr: err.stderr,
                  }
                : {
                      exitCode: -1,
                      stderr: err instanceof Error ? err.message : String(err),
                  };
    }
    const dropped = confirmsPrivilegesDropped(run);
    if (!dropped) {
        logger?.warn?.({
            message:
                'Sandbox review user still has a root path; credentialed tools will not run in this sandbox',
            context: logContext,
            metadata: {
                sandboxId: sandbox.sandboxId,
                exitCode: run.exitCode,
                stderr: (run.stderr ?? '').slice(-500),
            },
        });
    }
    return dropped;
}

@Injectable()
export class E2BSandboxService implements ISandboxProvider {
    private readonly logger = createLogger(E2BSandboxService.name);

    constructor(
        private readonly configService: ConfigService,
        private readonly egressPolicy?: ISandboxEgressPolicy,
    ) {}

    isAvailable(): boolean {
        return !!this.configService.get<string>('API_E2B_KEY');
    }

    isProxyConfigured(): boolean {
        return !!this.configService.get<string>('E2B_PROXY_HOST');
    }

    /** `fixed_ip` unless the policy says this team may leave direct. */
    private async resolveEgressRoute(
        params: CreateSandboxParams,
    ): Promise<{ route: EgressRoute; why: SandboxRouteWhy }> {
        const { organizationId, teamId } = params;
        if (!this.egressPolicy || !organizationId || !teamId) {
            return { route: 'fixed_ip', why: 'no_scope' };
        }
        try {
            return await this.egressPolicy.decide({ organizationId, teamId });
        } catch {
            return { route: 'fixed_ip', why: 'policy_failed' };
        }
    }

    /**
     * Takes this sandbox off the egress proxy: puts a `RETURN` for TCP at
     * the top of OUTPUT in the nat table, so no connection reaches the
     * template's SHADOWSOCKS jump. A rule at the top, not the jump removed,
     * so it holds even if the template's boot script appends the jump later.
     * False (the sandbox stays on the fixed IP) when that cannot be done.
     */
    private async useDirectEgress(
        sandbox: Sandbox,
        scope?: { organizationId?: string; teamId?: string },
    ): Promise<boolean> {
        const done = await this.runAsRoot(
            sandbox,
            [
                'command -v iptables >/dev/null 2>&1 || exit 0',
                `${EGRESS_BYPASS_CHECK} || iptables -t nat -I OUTPUT 1 -p tcp -j RETURN`,
                EGRESS_BYPASS_CHECK,
            ].join('; '),
        );
        if (!done) {
            this.logger.warn({
                message:
                    '[egress] could not take the sandbox off the egress proxy; staying on the fixed IP',
                context: E2BSandboxService.name,
                metadata: {
                    organizationId: scope?.organizationId,
                    teamId: scope?.teamId,
                    sandboxId: sandbox.sandboxId,
                },
            });
        }
        return done;
    }

    /**
     * Puts the sandbox back on the egress proxy: drops the bypass and makes
     * sure the jump to SHADOWSOCKS is there. False when the network could
     * not be changed; a failure of the git-only proxy (`setupProxy`) does
     * not undo it, the transparent proxy is what carries the clone.
     */
    private async useFixedIpEgress(sandbox: Sandbox): Promise<boolean> {
        const done = await this.runAsRoot(
            sandbox,
            [
                `while ${EGRESS_BYPASS_CHECK}; do iptables -t nat -D OUTPUT -p tcp -j RETURN || exit 1; done`,
                `${EGRESS_JUMP_CHECK} || iptables -t nat -A OUTPUT -p tcp -j SHADOWSOCKS`,
            ].join('; '),
        );
        if (!done) return false;
        try {
            await this.setupProxy(sandbox);
        } catch (error) {
            this.logger.warn({
                message:
                    '[egress] git proxy setup failed after going back to the fixed IP; cloning through the transparent proxy',
                context: E2BSandboxService.name,
                // Not the error itself: setupProxy's commands carry the
                // proxy config, and a command error carries their output.
                metadata: {
                    sandboxId: sandbox.sandboxId,
                    errorName: error instanceof Error ? error.name : 'unknown',
                },
            });
        }
        return true;
    }

    private async runAsRoot(sandbox: Sandbox, cmd: string): Promise<boolean> {
        try {
            const result = await sandbox.commands.run(cmd, {
                user: 'root',
                timeoutMs: TIMEOUTS.COMMAND_SHORT_MS,
            });
            return result.exitCode === 0;
        } catch (error) {
            if (!(error instanceof CommandExitError)) {
                this.logger.warn({
                    message: '[egress] root command failed',
                    context: E2BSandboxService.name,
                    error,
                    metadata: { sandboxId: sandbox.sandboxId },
                });
            }
            return false;
        }
    }

    /**
     * Clones on the route the sandbox is on. A direct clone that cannot
     * reach the host, or that the host refuses, is put back on the fixed IP
     * and tried once more; when that works, the team's Git host needs our
     * IP, and the team is marked so its next sandboxes start on it. Only a
     * plan that includes the fixed IP, on a team that did not turn it off
     * by hand, gets that second try: any other team gets the failure, said
     * in terms of the plan or of the switch when it looks like a firewall,
     * and in git's own words otherwise.
     */
    private async cloneWithEgressFallback(
        sandbox: Sandbox,
        params: CreateSandboxParams,
        route: EgressRoute,
    ): Promise<void> {
        if (route !== 'direct') {
            await this.cloneRepository(sandbox, params);
            return;
        }

        let reason: FixedIpReason;
        let directError: unknown;
        // An inconclusive check (the sandbox API failed, not the connection)
        // proves nothing: the clone then answers for itself.
        if (
            (await this.canReachGitHost(sandbox, params.cloneUrl)) !==
            'unreachable'
        ) {
            try {
                await this.cloneRepository(sandbox, params);
                return;
            } catch (error) {
                directError = error;
                reason = fixedIpReasonFrom(error);
            }
        } else {
            reason = 'unreachable';
        }

        const fallback = await this.fixedIpFallback(params);
        if (fallback !== 'allowed') {
            const firewall = firewallReasonFrom(reason, directError);
            this.logger.warn({
                message: `[egress] direct clone failed (${reason}) and the fixed IP is not available (${fallback})`,
                context: E2BSandboxService.name,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    sandboxId: sandbox.sandboxId,
                    platform: params.platform,
                    reason,
                    blockedBy: fallback,
                    looksLikeFirewall: Boolean(firewall),
                },
            });
            if (!firewall && directError) throw directError;
            throw new FixedEgressIpUnavailableError(
                firewall ?? 'unreachable',
                fallback,
                { cause: directError },
            );
        }

        if (!(await this.useFixedIpEgress(sandbox))) {
            if (directError) throw directError;
            await this.cloneRepository(sandbox, params);
            return;
        }

        // Throws when the clone fails on the fixed IP too: not an egress
        // problem, and nothing is marked.
        await this.cloneRepository(sandbox, params);

        this.logger.log({
            message: `[egress] direct clone failed (${reason}), cloned through the fixed IP`,
            context: E2BSandboxService.name,
            metadata: {
                organizationId: params.organizationId,
                teamId: params.teamId,
                sandboxId: sandbox.sandboxId,
                platform: params.platform,
                reason,
            },
        });
        if (this.egressPolicy && params.organizationId && params.teamId) {
            void this.egressPolicy
                .markFixedIpRequired(
                    {
                        organizationId: params.organizationId,
                        teamId: params.teamId,
                    },
                    reason,
                )
                .catch(() => undefined);
        }
    }

    /** Whether a failed direct clone may retry through the fixed IP (plan
     * and the team's switch). A doubt keeps the retry: it costs bytes,
     * never the review. */
    private async fixedIpFallback(
        params: CreateSandboxParams,
    ): Promise<FixedIpFallback> {
        const { organizationId, teamId } = params;
        if (!this.egressPolicy || !organizationId || !teamId) return 'allowed';
        try {
            return await this.egressPolicy.fixedIpFallback({
                organizationId,
                teamId,
            });
        } catch (error) {
            // The policy already answers a billing outage itself (it keeps
            // the retry, like routing keeps the marker); landing here is an
            // unexpected failure of the policy, recorded as such.
            this.logger.warn({
                message:
                    '[egress] could not decide the fixed IP fallback; retrying through the fixed IP',
                context: E2BSandboxService.name,
                error,
                metadata: { organizationId, teamId },
            });
            return 'allowed';
        }
    }

    /**
     * A TCP connect to the Git host, bounded: a firewall that drops our
     * packets would otherwise hold the clone for its whole timeout.
     * `unreachable` only when the connect itself failed or timed out (the
     * command ran and exited non-zero); `unknown` when the URL cannot be
     * read or the sandbox could not run the check.
     */
    private async canReachGitHost(
        sandbox: Sandbox,
        cloneUrl: string,
    ): Promise<'reachable' | 'unreachable' | 'unknown'> {
        let host: string;
        let port: string;
        try {
            const url = new URL(cloneUrl);
            host = url.hostname.replace(/^\[|\]$/g, '');
            port = url.port || (url.protocol === 'http:' ? '80' : '443');
        } catch {
            return 'unknown';
        }
        if (!host) return 'unknown';
        try {
            const result = await sandbox.commands.run(
                `timeout ${EGRESS_REACH_TIMEOUT_S} bash -c 'exec 3<>"/dev/tcp/$EGRESS_HOST/$EGRESS_PORT"'`,
                {
                    envs: { EGRESS_HOST: host, EGRESS_PORT: port },
                    timeoutMs: (EGRESS_REACH_TIMEOUT_S + 5) * 1000,
                },
            );
            return result.exitCode === 0 ? 'reachable' : 'unreachable';
        } catch (error) {
            return error instanceof CommandExitError
                ? 'unreachable'
                : 'unknown';
        }
    }

    async createSandboxWithRepo(
        params: CreateSandboxParams,
    ): Promise<SandboxInstance> {
        const { cloneUrl, authToken, branch, prNumber, platform } = params;
        const apiKey = this.configService.get<string>('API_E2B_KEY');

        if (!apiKey) {
            throw new Error('API_E2B_KEY is not configured');
        }

        this.logger.log({
            message: `[DEBUG] Creating E2B sandbox for PR#${prNumber ?? '?'} branch=${branch}`,
            context: E2BSandboxService.name,
            metadata: {
                cloneUrl,
                branch,
                prNumber,
                platform,
                hasAuthToken: !!authToken,
            },
        });

        const { sandbox, usedTemplate } = await this.createSandbox(apiKey, {
            ...(prNumber != null && { prNumber: String(prNumber) }),
            ...params.sandboxMetadata,
        });

        this.logger.log({
            message: `[DEBUG] E2B sandbox created (template=${usedTemplate}, id=${sandbox.sandboxId ?? 'unknown'})`,
            context: E2BSandboxService.name,
            metadata: { usedTemplate, sandboxId: sandbox.sandboxId },
        });

        try {
            // Install dependencies only when not using a pre-built template
            // When using a template, git/ripgrep and proxy are already configured
            if (!usedTemplate) {
                await this.installDependencies(sandbox);
            }

            // The template boots with every outbound TCP connection going
            // through the egress proxy (fixed IP). Teams whose Git host does
            // not need that IP leave direct instead; see
            // SandboxEgressPolicyService for who decides.
            const decision = usedTemplate
                ? await this.resolveEgressRoute(params)
                : ({ route: 'fixed_ip', why: 'no_template' } as const);
            let egressRoute: EgressRoute = decision.route;
            let why: SandboxRouteWhy = decision.why;
            if (
                egressRoute === 'direct' &&
                !(await this.useDirectEgress(sandbox, params))
            ) {
                egressRoute = 'fixed_ip';
                why = 'bypass_failed';
            }
            // One line per sandbox: which route it took and why. With the
            // clone fallback's own lines, this is how to tell who leaves
            // direct, who keeps the fixed IP, and who was refused.
            this.logger.log({
                message: `[egress] route=${egressRoute} (${why})`,
                context: E2BSandboxService.name,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    platform: params.platform,
                    sandboxId: sandbox.sandboxId,
                    route: egressRoute,
                    why,
                },
            });
            if (egressRoute === 'fixed_ip') {
                // Configure Shadowsocks proxy for IP tunneling (clients with restricted git access)
                await this.setupProxy(sandbox);
            }

            // Before any repository content arrives: from here on nothing
            // running as the review user can become root.
            const privilegesDropped =
                await this.dropReviewUserPrivileges(sandbox);

            await this.cloneWithEgressFallback(sandbox, params, egressRoute);

            // CLI mode: when the user's branch isn't pushed (or there are
            // uncommitted changes), the regular fetch above fails — we
            // instead fetch the merge-base SHA (always present on the
            // remote) and apply the local diff on top, recreating the
            // working state inside the sandbox.
            if (params.unifiedDiff && params.checkoutSha) {
                await this.applyLocalDiff(sandbox, params.unifiedDiff);
            }

            // Fetch base branch so git diff origin/${baseBranch}...HEAD works
            const resolvedBaseBranch = await this.fetchBaseBranch(
                sandbox,
                params,
            );

            // The checkout above is a shallow fetch with no submodule
            // handling, so every path the repository declares in
            // `.gitmodules` would otherwise be an empty directory the agent
            // reads as "this code does not exist" (#1939). It runs HERE, not
            // in `cloneRepository`, because the rule that bounds it needs the
            // base branch to already be in the sandbox.
            await fetchE2BSubmodules(
                sandbox,
                params.cloneUrl,
                params.authToken
                    ? this.buildAuthHeader(
                          params.platform,
                          params.authToken,
                          params.authUsername,
                      )
                    : undefined,
                {
                    logger: this.logger,
                    logContext: E2BSandboxService.name,
                    logMetadata: { prNumber: params.prNumber },
                    baseRef: resolvedBaseBranch
                        ? `origin/${resolvedBaseBranch}`
                        : undefined,
                },
            );

            const remoteCommands = this.buildRemoteCommands(sandbox);

            const cleanup = async () => {
                try {
                    await sandbox.kill();
                } catch (error) {
                    this.logger.warn({
                        message: `Failed to kill E2B sandbox${prNumber ? ` for PR#${prNumber}` : ` for branch ${branch}`}`,
                        context: E2BSandboxService.name,
                        error,
                    });
                }
            };

            return {
                remoteCommands,
                cleanup,
                type: 'e2b' as const,
                sandboxId: sandbox.sandboxId,
                baseBranch: resolvedBaseBranch,
                repoDir: REPO_DIR,
                privilegesDropped,
                run: (command: string, opts?: SandboxRunOptions) =>
                    runE2BCommand(sandbox, command, opts),
                readFile: async (
                    path: string,
                    opts?: { timeoutMs?: number },
                ): Promise<string> => {
                    return sandbox.files.read(path, {
                        requestTimeoutMs: opts?.timeoutMs ?? 600_000,
                    });
                },
                writeFile: async (
                    path: string,
                    content: string,
                ): Promise<void> => {
                    await sandbox.files.write(path, content);
                },
            };
        } catch (error) {
            // If setup fails, kill the sandbox before re-throwing
            try {
                await sandbox.kill();
            } catch {
                // Ignore cleanup errors
            }
            throw error;
        }
    }

    /**
     * Set an idle timeout on an existing sandbox.
     * Called by SandboxLeaseManager.release() when leaseCount hits 0 to set
     * a short idle window before E2B pauses the sandbox automatically.
     * The sandbox stays alive until idleMs elapses with no active connections.
     */
    async pauseAfterIdle(sandboxId: string, idleMs: number): Promise<void> {
        const apiKey = this.configService.get<string>('API_E2B_KEY');
        if (!apiKey) {
            throw new Error('API_E2B_KEY is not configured');
        }
        await Sandbox.setTimeout(sandboxId, idleMs, { apiKey });
        this.logger.log({
            message: `[DEBUG] pauseAfterIdle: set idleMs=${idleMs} on sandboxId=${sandboxId}`,
            context: E2BSandboxService.name,
            metadata: { sandboxId, idleMs },
        });
    }

    /**
     * Connect to an existing sandbox by ID, resuming it if it is paused.
     * SDK doc: "If the sandbox is paused, it will be automatically resumed"
     * (e2b/dist/index.d.ts:7990). autoResume: true at create time is what
     * makes this work — see createSandbox() above.
     * Called by SandboxLeaseManager.acquire() when state === 'READY'.
     */
    async connectExisting(sandboxId: string): Promise<Sandbox> {
        const apiKey = this.configService.get<string>('API_E2B_KEY');
        if (!apiKey) {
            throw new Error('API_E2B_KEY is not configured');
        }
        this.logger.log({
            message: `[DEBUG] connectExisting: connecting to sandboxId=${sandboxId}`,
            context: E2BSandboxService.name,
            metadata: { sandboxId },
        });
        return Sandbox.connect(sandboxId, {
            apiKey,
            timeoutMs: E2B_CONNECT_TIMEOUT_MS,
        });
    }

    private async installDependencies(sandbox: Sandbox): Promise<void> {
        const installResult = await sandbox.commands.run(
            'apt-get update -qq && apt-get install -y -qq git ripgrep shadowsocks-libev > /dev/null 2>&1',
            { timeoutMs: TIMEOUTS.INSTALL_MS, user: 'root' },
        );
        this.logger.log({
            message: `[DEBUG] apt-get install exitCode=${installResult.exitCode}`,
            context: E2BSandboxService.name,
            metadata: {
                exitCode: installResult.exitCode,
                stderr: installResult.stderr?.slice(0, 300),
            },
        });
    }

    private dropReviewUserPrivileges(sandbox: Sandbox): Promise<boolean> {
        return dropE2BReviewUserPrivileges(
            sandbox,
            this.logger,
            E2BSandboxService.name,
        );
    }

    private cloneAgainIn<T>(
        attempt: (format: GitObjectFormat, startOver: boolean) => Promise<T>,
        format: GitObjectFormat,
        prNumber?: number,
    ): Promise<T> {
        this.logger.warn({
            message: `[SANDBOX] Remote uses ${format} objects; checking out again in that format`,
            context: E2BSandboxService.name,
            metadata: { prNumber, format },
        });
        return attempt(format, true);
    }

    private async cloneRepository(
        sandbox: Sandbox,
        params: CreateSandboxParams,
    ): Promise<void> {
        const {
            cloneUrl,
            authToken,
            authUsername,
            branch,
            prNumber,
            platform,
            checkoutSha,
        } = params;

        // CLI mode with merge-base SHA: fetch that SHA directly. Avoids
        // depending on the user's branch existing on the remote (it may
        // not be pushed yet) — the merge-base is always there.
        // PR mode: fetch the PR refspec.
        // Otherwise: fetch the branch ref.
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
        // Skip auth header entirely for anonymous clones (trial users on
        // public repos). Without this guard we'd send `x-access-token:` with
        // an empty password — GitHub still accepts it for public reads but
        // it's noise; for private repos we want the real 401/404 fast.
        const hasAuth = !!authToken;
        const authHeader = hasAuth
            ? this.buildAuthHeader(platform, authToken, authUsername)
            : '';

        this.logger.log({
            message: `[DEBUG] Git clone starting: refspec=${refspec} localRef=${localRef} cloneUrl=${cloneUrl}`,
            context: E2BSandboxService.name,
            metadata: {
                refspec,
                localRef,
                cloneUrl,
                platform,
                hasProxy: this.isProxyConfigured(),
                hasAuth,
            },
        });

        // `refspec` and `localRef` are built from PR/branch data that can be
        // controlled by a forked PR author; `cloneUrl` is ours but still best
        // practice. Quote all three to keep the shell from interpreting any
        // metacharacters a crafted ref name could carry.
        const safeCloneUrl = shSingleQuote(cloneUrl);
        const safeRefspec = shSingleQuote(refspec);
        const safeLocalRef = shSingleQuote(localRef);

        const depth = params.includeParentCommit ? 2 : 1;
        // Git's messages pinned to English so a refusal of the remote's object
        // format can be told apart (git-object-format.ts).
        const fetchCmd = `LC_ALL=C git fetch --depth=${depth} -- ${safeCloneUrl} ${safeRefspec}:${safeLocalRef}`;

        const attempt = (format?: GitObjectFormat, startOver = false) =>
            sandbox.commands
                .run(
                    [
                        // A retry starts over: git cannot re-init a repository
                        // in another object format.
                        ...(startOver ? [`rm -rf ${REPO_DIR}`] : []),
                        `git init ${format ? `${objectFormatInitArgs(format).join(' ')} ` : ''}${REPO_DIR}`,
                        `cd ${REPO_DIR}`,
                        // Fetch using token from env var via git credential header (never touches disk/process args)
                        fetchCmd,
                        `git checkout ${safeLocalRef}`,
                        // Set a dummy remote for any tools that expect "origin" to exist
                        `git remote add origin ${safeCloneUrl}`,
                        // Block any push from the sandbox
                        `git remote set-url --push origin no-push-allowed`,
                    ].join(' && '),
                    {
                        timeoutMs: TIMEOUTS.CLONE_MS,
                        ...gitAuthEnvironment(cloneUrl, authHeader),
                    },
                )
                .catch((error) => {
                    if (error instanceof CommandExitError)
                        // The egress policy needs the native SDK error; the setup
                        // metadata contains only the command category and exit code.
                        Object.assign(
                            error,
                            sandboxSetupDetails('git-fetch', error.exitCode),
                        );
                    throw error;
                });

        // The checkout starts in git's default object format; a remote in the
        // other one (SHA-256 vs SHA-1) is refused, so it starts over in the
        // format the server named (#2960). Any other failure is not retried.
        // E2B throws a CommandExitError on a non-zero exit; a result that is
        // returned instead is read the same way.
        let cloneResult: { stdout?: string; stderr?: string; exitCode: number };
        // A full commit id says its format already (git-object-format.ts).
        const startedIn = commitIdObjectFormat(checkoutSha);
        let startedOver = false;
        // Asked only for the refusal that names no format, after a failure.
        const readClientFormat = async () =>
            (
                await sandbox.commands.run(
                    `git -C ${REPO_DIR} rev-parse --show-object-format`,
                    { timeoutMs: TIMEOUTS.VERIFY_MS },
                )
            ).stdout;
        try {
            cloneResult = await attempt(startedIn);
        } catch (error) {
            const refused =
                error instanceof CommandExitError
                    ? await refusedObjectFormat(
                          `${error.stderr}\n${error.stdout}`,
                          startedIn,
                          readClientFormat,
                      )
                    : undefined;
            if (!refused || refused === startedIn) throw error;
            startedOver = true;
            cloneResult = await this.cloneAgainIn(attempt, refused, prNumber);
        }
        // Once, never twice: a result that is still refused after starting over
        // is the failure.
        const returnedRefusal =
            !startedOver && cloneResult.exitCode !== 0
                ? await refusedObjectFormat(
                      `${cloneResult.stderr}\n${cloneResult.stdout}`,
                      startedIn,
                      readClientFormat,
                  )
                : undefined;
        if (returnedRefusal && returnedRefusal !== startedIn) {
            cloneResult = await this.cloneAgainIn(
                attempt,
                returnedRefusal,
                prNumber,
            );
        }
        this.logger.log({
            message: `[DEBUG] Git clone finished: exitCode=${cloneResult.exitCode} stdout=${(cloneResult.stdout || '').length}chars stderr=${(cloneResult.stderr || '').length}chars`,
            context: E2BSandboxService.name,
            metadata: {
                exitCode: cloneResult.exitCode,
                stdoutLength: cloneResult.stdout?.length ?? 0,
                stderrLength: cloneResult.stderr?.length ?? 0,
            },
        });

        if (cloneResult.exitCode !== 0) {
            throw Object.assign(
                new Error(
                    `Git clone failed in E2B sandbox (exit code ${cloneResult.exitCode}): ${cloneResult.stderr || cloneResult.stdout}`.slice(
                        0,
                        500,
                    ),
                ),
                sandboxSetupDetails('git-fetch', cloneResult.exitCode),
            );
        }

        // Submodules are fetched by the caller, AFTER the base branch is in
        // the sandbox: only a submodule declared identically on the base is
        // fetched, and that declaration is read from the base ref (#1939).

        // Verify repo contents after clone
        const verifyResult = await sandbox.commands.run(
            `ls -la ${REPO_DIR} && echo "---FILE-COUNT---" && find ${REPO_DIR} -maxdepth 2 -type f | head -20`,
            { timeoutMs: TIMEOUTS.VERIFY_MS },
        );
        this.logger.log({
            message: `[DEBUG] Repo contents after clone (first 500 chars): ${verifyResult.stdout?.slice(0, 500)}`,
            context: E2BSandboxService.name,
            metadata: {
                exitCode: verifyResult.exitCode,
                stdout: verifyResult.stdout?.slice(0, 500),
            },
        });
    }

    /**
     * Apply a unified diff on top of the currently-checked-out commit. Used
     * in CLI mode to recreate the user's local working state on top of the
     * merge-base SHA we just cloned. `--3way` makes apply tolerant to
     * context drift (it falls back to a 3-way merge using the blob SHAs
     * embedded in the diff). Failure is non-fatal: we log and continue —
     * worst case the agent reviews the merge-base instead of the user's
     * local changes, which is still better than self-contained mode.
     */
    private async applyLocalDiff(
        sandbox: Sandbox,
        unifiedDiff: string,
    ): Promise<void> {
        const PATCH_PATH = '/tmp/kodus-cli.patch';

        try {
            await sandbox.files.write(PATCH_PATH, unifiedDiff);
        } catch (error) {
            this.logger.warn({
                message:
                    '[DEBUG] Failed to write CLI diff to sandbox; agent will review merge-base only',
                context: E2BSandboxService.name,
                error,
            });
            return;
        }

        // Configure a dummy identity so `git apply --3way` (which records a
        // commit when it falls back) doesn't error on missing user.email.
        // Then try `git apply --3way` first; if that fails, retry with
        // `git apply --whitespace=fix` which is more permissive but loses
        // 3-way fallback. Last resort: log and move on.
        const result = await sandbox.commands.run(
            [
                `cd ${REPO_DIR}`,
                `git config user.email kodus-cli@kodus.local`,
                `git config user.name 'Kodus CLI'`,
                `git apply --3way --whitespace=nowarn ${PATCH_PATH}`,
            ].join(' && '),
            { timeoutMs: TIMEOUTS.COMMAND_LONG_MS },
        );

        if (result.exitCode === 0) {
            this.logger.log({
                message: `[DEBUG] CLI diff applied successfully on top of merge-base`,
                context: E2BSandboxService.name,
            });
            return;
        }

        this.logger.warn({
            message: `[DEBUG] git apply --3way failed (exit=${result.exitCode}), retrying with --whitespace=fix`,
            context: E2BSandboxService.name,
            metadata: {
                stderr: result.stderr?.slice(0, 500),
            },
        });

        const retry = await sandbox.commands.run(
            `cd ${REPO_DIR} && git apply --whitespace=fix --reject ${PATCH_PATH} || true`,
            { timeoutMs: TIMEOUTS.COMMAND_LONG_MS },
        );

        this.logger.warn({
            message: `[DEBUG] git apply fallback finished (exit=${retry.exitCode}); agent will see whichever hunks applied`,
            context: E2BSandboxService.name,
            metadata: {
                stdout: retry.stdout?.slice(0, 300),
                stderr: retry.stderr?.slice(0, 300),
            },
        });
    }

    /**
     * Fetch the base branch (e.g. main/develop) so that git diff origin/${baseBranch}...HEAD
     * works inside the sandbox. Returns the branch name on success, undefined on failure.
     * Failure is non-fatal — tools will fall back to the GitHub API.
     */
    private async fetchBaseBranch(
        sandbox: Sandbox,
        params: CreateSandboxParams,
    ): Promise<string | undefined> {
        const { cloneUrl, authToken, authUsername, platform } = params;
        // Azure Repos names branches in full ("refs/heads/main"). Pasted into
        // the refspec below that becomes "refs/heads/refs/heads/main", the
        // fetch fails, and every tool that needs the base tree — the
        // dependency baseline above all — silently loses it.
        const baseBranch = toBranchName(params.baseBranch);
        if (!baseBranch) return undefined;

        const hasAuth = !!authToken;
        const authHeader = hasAuth
            ? this.buildAuthHeader(platform, authToken, authUsername)
            : '';

        this.logger.log({
            message: `[DEBUG] Fetching base branch: ${baseBranch}`,
            context: E2BSandboxService.name,
            metadata: { baseBranch, hasAuth },
        });

        const safeBaseBranch = shSingleQuote(baseBranch);
        const safeCloneUrl = shSingleQuote(cloneUrl);

        const baseCmd = `cd ${REPO_DIR} && git fetch --depth=1 -- ${safeCloneUrl} refs/heads/${safeBaseBranch}:refs/remotes/origin/${safeBaseBranch}`;

        try {
            const result = await sandbox.commands.run(baseCmd, {
                timeoutMs: TIMEOUTS.CLONE_MS,
                ...gitAuthEnvironment(cloneUrl, authHeader),
            });

            if (result.exitCode === 0) {
                this.logger.log({
                    message: `[DEBUG] Base branch fetched successfully: origin/${baseBranch}`,
                    context: E2BSandboxService.name,
                });
                return baseBranch;
            }

            this.logger.warn({
                message: `[DEBUG] Failed to fetch base branch ${baseBranch}: exitCode=${result.exitCode} stderr=${(result.stderr || '').slice(0, 300)}`,
                context: E2BSandboxService.name,
            });
            return undefined;
        } catch (error) {
            this.logger.warn({
                message: `[DEBUG] Error fetching base branch ${baseBranch}, tools will use API fallback`,
                context: E2BSandboxService.name,
                error,
            });
            return undefined;
        }
    }

    private async createSandbox(
        apiKey: string,
        metadata?: Record<string, string>,
    ): Promise<{ sandbox: Sandbox; usedTemplate: boolean }> {
        metadata = {
            ...metadata,
            [E2B_DEPLOYMENT_METADATA_KEY]: e2bDeploymentTag(
                this.configService.get<string>('API_NODE_ENV'),
            ),
        };
        const isGraphStage =
            metadata?.stage === 'graph-build' ||
            metadata?.stage === 'graph-incremental';

        // Use dedicated graph template (2 GB) for graph build stages,
        // fall back to the default template (1 GB) for everything else.
        const templateId =
            (isGraphStage
                ? this.configService.get<string>('API_E2B_TEMPLATE_GRAPH_ID')
                : undefined) ??
            this.configService.get<string>('API_E2B_TEMPLATE_ID');

        if (templateId) {
            try {
                // autoResume: true is required — SDK default is false; omitting it causes Sandbox.connect() to throw on paused sandboxes
                const sandbox = await Sandbox.create(templateId, {
                    timeoutMs: SANDBOX_TIMEOUT_MS,
                    apiKey,
                    metadata,
                    lifecycle: { onTimeout: 'pause', autoResume: true }, // SBX-03: pause not kill; autoResume must be explicit
                    // envd (which runs commands as any user, root included)
                    // answers only with the access token the SDK holds, so
                    // a process inside the sandbox cannot use it. The privilege
                    // drop relies on it. Since e2b 2.51 every sandbox is created
                    // secured (v2 endpoint) and this option is deprecated and
                    // ignored; kept so a downgrade cannot silently lose it.
                    secure: true,
                });
                return { sandbox, usedTemplate: true };
            } catch (error) {
                this.logger.warn({
                    message: `Failed to create E2B sandbox with template "${templateId}", falling back to default`,
                    context: E2BSandboxService.name,
                    error,
                });
            }
        }

        // autoResume: true is required — SDK default is false; omitting it causes Sandbox.connect() to throw on paused sandboxes
        const sandbox = await Sandbox.create({
            timeoutMs: SANDBOX_TIMEOUT_MS,
            apiKey,
            metadata,
            lifecycle: { onTimeout: 'pause', autoResume: true }, // SBX-03: pause not kill; autoResume must be explicit
            secure: true, // see the templated create above
        });
        return { sandbox, usedTemplate: false };
    }

    private async setupProxy(sandbox: Sandbox): Promise<void> {
        const host = this.configService.get<string>('E2B_PROXY_HOST');
        if (!host) {
            this.logger.log({
                message: `[DEBUG] No E2B_PROXY_HOST configured, skipping proxy setup`,
                context: E2BSandboxService.name,
            });
            return;
        }

        const port = this.configService.get<string>('E2B_PROXY_PORT') ?? '8388';
        const password = this.configService.get<string>('E2B_PROXY_PASSWORD');
        const method =
            this.configService.get<string>('E2B_PROXY_METHOD') ?? 'aes-256-gcm';

        if (!password) {
            throw new Error(
                'E2B_PROXY_PASSWORD is required when E2B_PROXY_HOST is set',
            );
        }

        // Start ss-local daemon listening on SOCKS5 port 1080. The password
        // goes in a root-only config file: a process's arguments are readable
        // by every user of the sandbox, the review user included. `-f` is how
        // shadowsocks-libev daemonizes; it has no `-d start`.
        const config = `${ROOT_ONLY_DIR}/${SS_LOCAL_CONFIG_FILE}`;
        await sandbox.commands.run(
            [
                `umask 077 && mkdir -p ${ROOT_ONLY_DIR}`,
                `printf '%s' "$SS_CONFIG" > ${config}`,
                `ss-local -c ${config} -s ${shSingleQuote(host)} -p ${shSingleQuote(port)} -l 1080 -m ${shSingleQuote(method)} -f /run/ss-local.pid`,
            ].join(' && '),
            {
                timeoutMs: TIMEOUTS.PROXY_DAEMON_MS,
                user: 'root',
                envs: { SS_CONFIG: JSON.stringify({ password }) },
            },
        );

        // Route all git traffic through the SOCKS5 proxy
        await sandbox.commands.run(
            'git config --global http.proxy socks5://127.0.0.1:1080',
            { timeoutMs: TIMEOUTS.PROXY_CONFIG_MS },
        );

        this.logger.log({
            message: `[DEBUG] Proxy configured: ${host}:${port} method=${method}`,
            context: E2BSandboxService.name,
        });
    }

    private buildAuthHeader(
        platform: PlatformType,
        token: string,
        username?: string,
    ): string {
        // Bitbucket's #1168 nuance (ATATT tokens need the literal username
        // `x-bitbucket-api-token-auth`, not the account username) lives in
        // the standalone `buildGitAuthHeader` now — see it for the full
        // rationale. Delegates so this and `syncE2BSandboxRepo` can never
        // drift, same reasoning as `buildE2BRemoteCommands`.
        return buildGitAuthHeader(platform, token, username);
    }

    private getPrRefspec(
        platform: PlatformType,
        prNumber: number,
        cloneUrl: string,
        branch: string,
    ): string {
        // Delegates to the standalone `resolvePrRefspec` so the create path
        // and `syncE2BSandboxRepo` (reconnect path) can never drift.
        return resolvePrRefspec(platform, prNumber, cloneUrl, branch);
    }

    private buildRemoteCommands(sandbox: Sandbox): RemoteCommands {
        // Delegates to the single shared implementation so the creator and the
        // SandboxLeaseManager reconnect path can never drift again.
        return buildE2BRemoteCommands(sandbox, {
            logger: this.logger,
            logContext: E2BSandboxService.name,
        });
    }
}
// sandbox-test
