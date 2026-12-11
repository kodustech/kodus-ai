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
    // A setup that ended active is ready, even when an attempt failed first and Kody's repair booted it.
    if (setup.state === "active") {
        const ready = took !== undefined ? `Finished ready in ${formatDurationMs(took)}` : "Finished ready";
        return failed.length
            ? `${ready}, after Kody repaired ${plural(failed.length, "failed step", "failed steps")}.`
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

const ERROR_LINE = /\b(error|err!|failed|fatal|exception|cannot|could not|not found|denied|refused|enoent|eacces|timed? ?out)\b/i;
/** Docker's and BuildKit's own wrapper lines: they say a step failed, never why. */
const WRAPPER_LINE = /failed to solve|did not complete successfully|exit code:?\s*\d+|^#\d+ (?:DONE|CACHED)/i;
const KEY_LINE_CHARS = 240;

/**
 * The line of a failed step's log a person acts on: the last line naming an error that is not Docker's own wrapper
 * ("failed to solve ... exit code: 1"), else the last line naming an error, else the last line. A short one-line detail
 * is returned as it is. QA, 2026-12-10: a failed setup step showed the whole docker log inline.
 */
export const keyErrorLine = (detail: string): string => {
    const lines = detail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length <= 1 && detail.length <= KEY_LINE_CHARS) return detail.trim();
    const errors = lines.filter((l) => ERROR_LINE.test(l));
    const line = errors.filter((l) => !WRAPPER_LINE.test(l)).at(-1) ?? errors.at(-1) ?? lines.at(-1) ?? "";
    if (line.length <= KEY_LINE_CHARS) return line;
    // Never cut between the two halves of a surrogate pair (an emoji in the log).
    let end = KEY_LINE_CHARS - 1;
    const last = line.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    return `${line.slice(0, end)}…`;
};
