import { PlatformType } from '@libs/core/domain/enums';
import { RemoteCommands } from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';

export interface CreateSandboxParams {
    cloneUrl: string;
    authToken: string;
    branch: string;
    platform: PlatformType;
    /** Platform username for auth (required by Bitbucket App Passwords) */
    authUsername?: string;
    prNumber?: number;
    /** Base branch of the PR (e.g. "main", "develop"). Used to fetch the base ref so git diff works in the sandbox. */
    baseBranch?: string;
    /**
     * CLI-only: SHA to checkout instead of fetching `refs/heads/<branch>`.
     * Set to the user's local merge-base when the branch hasn't been pushed
     * yet. After the SHA is checked out, `unifiedDiff` (if any) is applied
     * on top, recreating the user's local working state on the remote-known
     * base. Falsy → fall back to legacy clone-by-branch.
     */
    checkoutSha?: string;
    /** Include the direct parents for graph jobs that compare the checked-out tree. */
    includeParentCommit?: boolean;
    /**
     * CLI-only: unified diff to `git apply --3way` on top of `checkoutSha`
     * after clone. Recreates branches that aren't pushed and uncommitted
     * working-tree changes inside the sandbox.
     */
    unifiedDiff?: string;
    /** Arbitrary key-value tags forwarded to the sandbox provider (e.g. E2B metadata for filtering/monitoring). */
    sandboxMetadata?: Record<string, string>;
    /**
     * The organization and team the sandbox works for. Decides whether it
     * needs the fixed egress IP (SandboxEgressPolicyService); without them
     * it keeps the fixed IP. Never sent to the E2B API. The runtime-sandbox
     * provider also needs the organization (a cell claim is an org's).
     */
    organizationId?: string;
    teamId?: string;
    /**
     * Runtime sandbox only: team CLIs installed into a user prefix while the
     * sandbox is still open to `egressAllow`, before its egress is sealed.
     * Other providers ignore it (E2B installs as root after creation).
     */
    cliInstalls?: PreSealCliInstall[];
}

export interface PreSealCliInstall {
    /** Stable key of the (agent, CLI) pair; names the prefix directory. */
    id: string;
    /** Pinned install command, already validated. */
    argv: string[];
    binary: string;
    /** Registry hosts the install needs while the sandbox is open. */
    egressAllow: string[];
}

export interface PreSealCliInstallResult {
    /** Absolute path of the installed binary, inside the prefix. */
    binaryPath?: string;
    /** Runs the binary: the workspace is noexec, so it is `<interpreter> <binaryPath>`. */
    interpreter?: string;
    /** The prefix the CLI runs with as HOME (the workspace prefix, or the throwaway home when `prefix` is set). */
    home: string;
    /**
     * Set when the CLI came from a tool layer of the cell: the read-only mount
     * (/opt/kcli/<id>) the CLI's files are under, while `home` is a throwaway
     * writable directory. Absent: the CLI was installed into `home` itself.
     */
    prefix?: string;
    error?: string;
}

export interface SandboxRunOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
    envs?: Record<string, string>;
    asRoot?: boolean;
}

export function sandboxSetupDetails(
    operation: 'git-fetch' | 'graph-install',
    exitCode: number,
) {
    return { sandboxSetup: { operation, exitCode } };
}

export interface SandboxRunResult {
    stdout: string;
    stderr?: string;
    exitCode: number;
}

/**
 * How one lease used its sandbox: when it was handed out, when its holder
 * started its first command and finished its last one, and when the lease
 * went back. `stopAt` is set only when that release left the sandbox with no
 * holder: the stop it scheduled (E2B pauses and the idle-kill cron kills it; a
 * local checkout is deleted at once). A holder that joins before then cancels
 * it, and the sandbox runs on that holder's time.
 */
export interface SandboxUsage {
    consumer: string;
    acquiredAt: Date;
    firstUsedAt?: Date;
    lastUsedAt?: Date;
    releasedAt?: Date;
    stopAt?: Date;
}

export interface SandboxInstance {
    remoteCommands: RemoteCommands;
    cleanup: () => Promise<void>;
    /** Which sandbox provider created this instance */
    type: 'e2b' | 'local' | 'runtime' | 'null';
    /**
     * Stable identifier the lease manager persists on the lease doc so a
     * second consumer can warm-resume by reconnecting via the provider.
     * For e2b this is the E2B sandboxId; for local it is a generated id;
     * for null it is the empty string (marker for "no real sandbox").
     */
    sandboxId: string;
    /** Base branch fetched in the sandbox (e.g. "main"). Allows tools to run git diff origin/${baseBranch}...HEAD */
    baseBranch?: string;
    /** Absolute path to the repo root inside the sandbox */
    repoDir: string;
    /**
     * True when the sandbox's review user lost every way to become root
     * (sudo and setuid binaries) before any repository content arrived.
     * Only then may a sandbox hold credentials that other users must not
     * reach (custom agent CLIs). Unset means unknown, and is treated as no.
     */
    privilegesDropped?: boolean;
    /** Runtime sandbox: outcome of each pre-seal CLI install, by install id. */
    cliInstalls?: Record<string, PreSealCliInstallResult>;
    /**
     * Run a shell command inside the sandbox.
     * `envs` are merged into the process environment for this command only
     * (used e.g. for GIT_AUTH_HEADER during linked-repo clones — token never
     * lands in the command string).
     * `asRoot` runs it as root through the provider's own channel, never
     * through the review user. Only the isolated (E2B) sandbox supports it;
     * the others refuse the command.
     */
    run(command: string, opts?: SandboxRunOptions): Promise<SandboxRunResult>;
    /** Read a file from the sandbox filesystem */
    readFile(path: string, opts?: { timeoutMs?: number }): Promise<string>;
    /** Write a file to the sandbox filesystem */
    writeFile(
        path: string,
        content: string,
        opts?: { timeoutMs?: number },
    ): Promise<void>;
    /**
     * This lease's use of the sandbox so far. Set by the lease manager on the
     * instances it hands out; absent on the null sandbox.
     */
    usage?(): SandboxUsage;
}

export interface ISandboxProvider {
    /** Whether this provider is configured and ready to use */
    isAvailable(): boolean;

    /** Create a sandbox with the repo cloned and ready */
    createSandboxWithRepo(
        params: CreateSandboxParams,
    ): Promise<SandboxInstance>;

    /**
     * Reattach to a sandbox a previous holder left in place (a joiner).
     * Optional: providers whose instances cannot be joined (E2B reconnects by
     * id, Runtime and null sandboxes are single-lease) do not implement it.
     * Returns null when the sandbox is no longer usable.
     */
    reconnectSandbox?(sandboxId: string): Promise<SandboxInstance | null>;
}

export const SANDBOX_PROVIDER_TOKEN = Symbol('SANDBOX_PROVIDER_TOKEN');

/**
 * A branch as a host reports it, reduced to the name git wants.
 *
 * Azure Repos spells branches in full ("refs/heads/main"). Everything that
 * builds a ref from a sandbox's base branch writes `origin/<branch>`, which
 * becomes `origin/refs/heads/main` and resolves to nothing — the dependency
 * baseline then silently disappears. Normalize wherever a branch enters the
 * sandbox so the fetch and the consumers cannot disagree.
 */
export const toBranchName = (branch?: string): string | undefined =>
    branch?.replace(/^refs\/heads\//, '');
