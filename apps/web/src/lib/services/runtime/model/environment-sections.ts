import type { ForkPullRequestPolicy, RuntimeEnvironment } from "../contracts";
import { formatDurationMs } from "../format";
import {
    environmentSetupMs,
    isEnvironmentBusy,
    setupStepTitle,
} from "./environment";
import { machineSizeOption } from "./machine-size";

// The one line a closed section of the environment page carries, so the
// page reads without opening it: where the last setup ended, and what each
// setting is now.

/** Where the last setup is or ended: "Stopped at Boot on a machine after 4 min 10 s." */
export const setupTakeaway = (
    env: Pick<RuntimeEnvironment, "state" | "setup">,
): string => {
    const setup = env.setup;
    if (!setup)
        return isEnvironmentBusy(env)
            ? "Waiting for the Runtime to pick up the request."
            : "No setup recorded yet.";
    const running = setup.steps.find((s) => s.state === "running");
    if (running && isEnvironmentBusy(env))
        return `Now: ${setupStepTitle(running)}.`;
    const took = environmentSetupMs(env);
    const after = took !== undefined ? ` after ${formatDurationMs(took)}` : "";
    const failed = setup.steps.filter((s) => s.state === "failed");
    // A setup that ended active is ready, even when an attempt failed first and Kody's repair booted it. The repair is
    // read from the setup's repairs, not its failed steps: a refused bake or pool, or a boot retried on a fresh download
    // token, fails a step no repair touched (review of #2981).
    if (setup.state === "active") {
        const ready = took !== undefined ? `Finished ready in ${formatDurationMs(took)}` : "Finished ready";
        const rewrites = setup.repairs ?? [];
        return rewrites.some((r) => r.outcome === "booted")
            ? `${ready}, after Kody rewrote the setup file${rewrites.length > 1 ? ` ${rewrites.length} times` : ""}.`
            : `${ready}.`;
    }
    if (failed[0]) return `Stopped at ${setupStepTitle(failed[0])}${after}.`;
    if (isEnvironmentBusy(env)) return "Setting up.";
    return `Did not finish ready${after}.`;
};

const FORKS: Record<ForkPullRequestPolicy, string> = {
    require_approval: "forks wait for a maintainer",
    skip: "forks do not run",
    run: "forks run without approval",
};

const plural = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;

/** "Default machine size · forks wait for a maintainer · 1 machine kept ready · no extra outbound hosts". */
export const settingsTakeaway = (
    env: Pick<
        RuntimeEnvironment,
        "machineSize" | "forkPullRequests" | "pool" | "egressApprovals"
    >,
): string => {
    const parts: string[] = [];
    if (env.machineSize !== undefined) {
        const option = env.machineSize
            ? machineSizeOption(env.machineSize)
            : undefined;
        parts.push(
            option?.size ? `${option.label} machines` : "Default machine size",
        );
    }
    const forks = env.forkPullRequests && FORKS[env.forkPullRequests];
    if (forks) parts.push(forks);
    if (env.pool)
        parts.push(
            env.pool.size > 0
                ? `${plural(env.pool.size, "machine", "machines")} kept ready`
                : "no machine kept ready",
        );
    const hosts = env.egressApprovals?.length ?? 0;
    parts.push(
        hosts
            ? `${plural(hosts, "approved outbound host", "approved outbound hosts")}`
            : "no extra outbound hosts",
    );
    const line = parts.join(" · ");
    return line.charAt(0).toUpperCase() + line.slice(1);
};

const ERROR_LINE = /\b(?:error|failed|fatal|exception|cannot|could not|not found|denied|refused|enoent|eacces|timed? ?out)\b|\berr!/i;
/** Docker's and BuildKit's own wrapper lines: they say a step failed, never why. */
const WRAPPER_LINE = /failed to solve|did not complete successfully|exit code:?\s*\d+|^#\d+ (?:DONE|CACHED)/i;
const KEY_LINE_CHARS = 240;

/** BuildKit's "#12 2.104 " step and time prefix. */
const stripBuildPrefix = (line: string) => line.replace(/^#\d+\s+[\d.]+\s+/, "");

/** npm's own bookkeeping around an error: the code and errno lines, and where it wrote its debug log in the container. */
const NPM_TRAILER = /^npm (?:ERR!|error)\s+(?:code|errno|syscall|path|A complete log of this run|Log files were not saved)\b|^npm (?:ERR!|error)\s*$/i;

/**
 * A line that names a failure's cause: an error code (ERR_PNPM_…), npm's error line, a system error code (case aside),
 * or an `Error: …` / `…Error:` / `…Exception:` line in that case. A bare "error"/"fatal" line is not one: a tool's
 * header ("error during build:"), git's "fatal: not a git repository" and pip's "ERROR: pip's dependency resolver …"
 * come before the real cause (review of #2981).
 */
const CAUSE_CODE = /\bERR_[A-Z0-9_]{3,}\b|^npm (?:ERR!|error)\s|\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENOENT|EACCES)\b/i;
const CAUSE_ERROR = /\b\w*(?:Error|Exception):/;
const isCause = (line: string) => CAUSE_CODE.test(line) || CAUSE_ERROR.test(line);

/**
 * The line of a failed step's log a person acts on: the first line naming a cause (isCause), else the last line naming
 * an error that is not Docker's own wrapper ("failed to solve ... exit code: 1") nor npm's trailer, else the last line
 * naming an error, else the last line. A short one-line detail
 * is returned as it is. QA, 2026-12-10: a failed setup step showed the whole docker log inline.
 */
export const keyErrorLine = (detail: string): string => {
    // A stored step detail over its bound is spliced with " … " (blockerMessage): each part is a line of its own.
    const lines = detail.split(/\r?\n| … /).map((l) => l.trim()).filter(Boolean);
    if (lines.length <= 1 && detail.length <= KEY_LINE_CHARS) return detail.trim();
    const told = (l: string) => {
        const text = stripBuildPrefix(l);
        return !WRAPPER_LINE.test(text) && !NPM_TRAILER.test(text);
    };
    // The first line naming a cause, as the worker's causeLine picks it; else the last error line that says more than
    // Docker's wrapper or npm's trailer; else the last error line; else the last line.
    const cause = lines.find((l) => told(l) && isCause(stripBuildPrefix(l)));
    const errors = lines.filter((l) => ERROR_LINE.test(l));
    const line = cause ?? errors.filter(told).at(-1) ?? errors.at(-1) ?? lines.at(-1) ?? "";
    if (line.length <= KEY_LINE_CHARS) return line;
    // Never cut between the two halves of a surrogate pair (an emoji in the log).
    let end = KEY_LINE_CHARS - 1;
    const last = line.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    return `${line.slice(0, end)}…`;
};
