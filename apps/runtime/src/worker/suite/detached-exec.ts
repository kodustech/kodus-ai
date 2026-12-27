import { createHash } from 'crypto';

import type { EnvError, EnvironmentRuntime, StepResult } from '@libs/runtime/environment';
import { EXEC_SERVICE_PATTERN } from '@libs/runtime/protocol/messages';

// A suite command run detached (docs/runtime/e2e-suites.md section 4, D3). `exec` caps `timeoutMs` at 600 s and a
// call returns 192 KiB, so a 10 to 25 minute runner does not fit one call. The shard driver starts the command in
// the claim with one short exec (a wrapper that backgrounds it and writes its exit status and log to a state
// directory), then polls with short execs: the state, the result files that exist, the tail of the log. No protocol
// change; a first-class exec.start and exec.poll is the better end state (D3) and would replace this file alone.
//
// Deterministic where it matters to a workflow: the clock and the sleeps are injected, and every call carries a
// step id derived from the key and the poll number, so a replay asks the cell the same questions.

/** The longest any one call of this file may ask for: far under the protocol's 600 s. */
export const POLL_TIMEOUT_MS = 60_000;
export const DEFAULT_POLL_MS = 5_000;
/** Consecutive polls the transport may lose before the shard is infra. */
export const MAX_LOST_POLLS = 3;
/**
 * How long, in a row, docker may fail to start the poll in the container before the shard is infra: a container at its task cap
 * ("unable to spawn stage-1: Resource temporarily unavailable"). The command is still running and frees tasks as its specs end,
 * so it is asked again for minutes, not three times.
 */
export const REFUSED_POLLS_MS = 5 * 60_000;
/**
 * `docker exec` could not create the process in a container that is there (seen at the task cap): the script did not run. The
 * daemon's code for a runtime error it cannot name (moby `setExitCodeFromError`, `exitUnknown`); the cap's EAGAIN is one. 126 is
 * not asked again: docker gives it to a start refused for permission (no wait fixes it), and a shell to a command it found and
 * could not run, after the script started.
 */
const EXEC_NOT_CREATED = 128;
/**
 * Statuses of a poll that no wait brings back: 1 is the daemon's own no (the container stopped, was removed or is paused), 124
 * the cell's for a poll past its time, 126 and 127 a shell that is not there to run. The poll script itself always exits 0, so
 * any other status is a poll that could not run for lack of tasks (EXEC_NOT_CREATED, or its shell that could not fork).
 */
const NOT_REFUSALS: readonly number[] = [1, 124, 126, 127];
const DEFAULT_STATE_DIR = '/tmp/kodus-suite';
const LOG_TAIL_BYTES = 2_048;

/** What the poll script prints on its first line (`state=...`); the fake environment of the specs prints the same. */
export const POLL_STATES = { running: 'running', exited: 'exited:', dead: 'dead' } as const;

export interface DetachedRunInput {
    /** Only `exec` of the environment runtime is used. */
    env: Pick<EnvironmentRuntime, 'exec'>;
    claimId: string;
    /** Names the run: the state directory and the step ids. Letters, digits, `.`, `_`, `-`. */
    key: string;
    command: string;
    /** Relative to the checkout; the command and the results glob both start there. */
    cwd?: string;
    /**
     * The compose service the command runs in (the recipe's `suite.service`): the start, every poll, the kill and the final
     * read all name it, so they all see the same container's files and process. Absent: the recipe's public service.
     */
    service?: string;
    /** Plain values the command runs with (the recipe's suite.env). */
    envVars?: Record<string, string>;
    suiteBindings?: true;
    /** Where the runner writes its result files, relative to `cwd` (`suite.results.junit`): a path pattern. */
    resultsGlob: string;
    /** The shard's cap: past it the command is stopped. */
    timeoutMs: number;
    pollMs?: number;
    stateDir?: string;
    now(): number;
    sleep(ms: number): Promise<void>;
    /** A cancel: aborted, the command and its children are stopped (as at the timeout) and what finished is named. Seen before the start and after each poll. */
    signal?: AbortSignal;
    /** Called after every answered poll with what exists now, so the engine can read results as they appear. */
    onPoll?(p: { resultFiles: string[]; logTail: string; elapsedMs: number }): void | Promise<void>;
    /** Called for every start or poll the container refused: the command is not lost, so the caller keeps what it holds for it (lease, demand). */
    onRefused?(): void | Promise<void>;
}

export type InfraReason = 'no_result_file' | 'transport_lost' | 'exec_refused' | 'start_failed' | 'bad_results_glob' | 'bad_input' | 'service_unsupported';

export type DetachedOutcome =
    /** The command exited on its own; red specs are results, so a non-zero status with result files is still this. */
    | { outcome: 'finished'; exitCode: number; resultFiles: string[]; logTail: string; durationMs: number }
    /** The process died with no exit status but left result files: the engine keeps them and re-runs the rest once. */
    | { outcome: 'crashed'; resultFiles: string[]; logTail: string; durationMs: number }
    /** The shard cap passed: the command was stopped; what finished is named. */
    | { outcome: 'timeout'; resultFiles: string[]; logTail: string; durationMs: number; survived?: true }
    /** The caller cancelled (`signal`): the command was stopped; what finished is named. */
    | { outcome: 'cancelled'; resultFiles: string[]; logTail: string; durationMs: number; survived?: true }
    /** Never a regression: the runner left no result file, or the cell could not be asked (the closed list of section 9.2). */
    | { outcome: 'infra'; reason: InfraReason; exitCode?: number; logTail?: string; durationMs: number };

const KEY = /^[A-Za-z0-9._-]{1,128}$/;
/** A path pattern: no shell syntax but `*` and `?`, relative, inside the directory it starts in. */
const SAFE_PATH = /^[A-Za-z0-9_.\/*?-]{1,256}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * A results glob that stays inside the directory it starts in: no absolute path, no `..`, and no segment that starts with a
 * dot and holds a wildcard (`.?` and `.*` expand to `..` in the shell).
 */
export const safeResultsGlob = (p: string): boolean =>
    SAFE_PATH.test(p) && !p.startsWith('/') && p.split('/').every((seg) => seg !== '..' && !(seg.startsWith('.') && /[*?]/.test(seg)));
const safePath = safeResultsGlob;
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export async function runDetached(i: DetachedRunInput): Promise<DetachedOutcome> {
    const t0 = i.now();
    const took = () => i.now() - t0;
    const infra = (reason: InfraReason, extra: { exitCode?: number; logTail?: string } = {}): DetachedOutcome => ({ outcome: 'infra', reason, ...extra, durationMs: took() });
    if (!safePath(i.resultsGlob)) return infra('bad_results_glob');
    const cwd = i.cwd ?? '.';
    if (i.service !== undefined && !EXEC_SERVICE_PATTERN.test(i.service)) return infra('bad_input');
    const where = i.service !== undefined ? { service: i.service } : {};
    if (!KEY.test(i.key) || !safePath(cwd) || Object.keys(i.envVars ?? {}).some((n) => !ENV_NAME.test(n))) return infra('bad_input');
    const dir = `${i.stateDir ?? DEFAULT_STATE_DIR}/${i.key}`;
    if (!/^[A-Za-z0-9._\/-]+$/.test(dir)) return infra('bad_input');

    if (i.signal?.aborted) return { outcome: 'cancelled', resultFiles: [], logTail: '', durationMs: took() };
    const deadline = t0 + i.timeoutMs;
    const pollMs = i.pollMs ?? DEFAULT_POLL_MS;
    const start = (stepId: string) =>
        i.env.exec(i.claimId, {
            stepId,
            command: startScript(dir, cwd, i.command, i.envVars ?? {}, i.suiteBindings),
            ...(i.suiteBindings ? { suiteBindings: true } : {}),
            timeoutMs: Math.max(1, Math.min(POLL_TIMEOUT_MS, deadline - i.now())),
            ...where,
        });
    let started = await start(`${i.key}:start`);
    const retryUntil = Math.min(deadline, i.now() + REFUSED_POLLS_MS);
    // The script did not run, so asking again starts nothing twice. Each ask has its own step id: the cell answers a repeated one from memory.
    for (let again = 1; answered(started) && started.exitCode === EXEC_NOT_CREATED; again++) {
        await i.onRefused?.();
        await i.sleep(Math.min(pollMs, Math.max(0, retryUntil - i.now())));
        if (i.signal?.aborted) break;
        if (i.now() >= deadline) return { outcome: 'timeout', resultFiles: [], logTail: '', durationMs: took() };
        if (i.now() >= retryUntil) return infra('exec_refused', started.stderr.trim() ? { logTail: started.stderr.trim() } : {});
        started = await start(`${i.key}:again-${again}:start`);
    }
    // Cancelled with nothing started: there is nothing to stop. Any other start (a lost answer too) may have left the command running, and is stopped below.
    if (i.signal?.aborted && answered(started) && started.exitCode === EXEC_NOT_CREATED) return { outcome: 'cancelled', resultFiles: [], logTail: '', durationMs: took() };
    // A cell that cannot run in a named service ran nothing: the shard is infra with its own reason, never a failed spec.
    if ('code' in started && started.code === 'exec_service_unavailable') return infra('service_unsupported');
    if (!i.signal?.aborted && (!answered(started) || started.exitCode !== 0)) return infra('start_failed', 'stderr' in started && started.stderr.trim() ? { logTail: started.stderr.trim() } : {});

    let lost = 0;
    let refusedSince: number | undefined;
    let n = 0;
    let last: Report | undefined;
    for (;;) {
        const remaining = deadline - i.now();
        if (remaining <= 0 || i.signal?.aborted) break;
        await i.sleep(Math.min(pollMs, remaining));
        n++;
        const answer = await i.env.exec(i.claimId, { stepId: `${i.key}:poll:${n}`, command: pollScript(dir, cwd, i.resultsGlob), timeoutMs: POLL_TIMEOUT_MS, ...where });
        const report = answered(answer) && answer.exitCode === 0 ? parseReport(answer.stdout) : undefined;
        if (!report) {
            // What docker said goes last: it is why the poll failed, and the runner's own tail says nothing about it.
            const said = 'stderr' in answer ? answer.stderr.trim() : '';
            const logTail = [last?.logTail, said].filter(Boolean).join('\n');
            if (refused(answer)) {
                refusedSince ??= i.now();
                lost = 0; // the cell answered: the transport is there
                if (i.now() - refusedSince >= REFUSED_POLLS_MS) return infra('exec_refused', { ...(logTail ? { logTail } : {}) });
                await i.onRefused?.();
                continue;
            }
            if (++lost >= MAX_LOST_POLLS) return infra('transport_lost', { ...(logTail ? { logTail } : {}) });
            continue;
        }
        lost = 0;
        refusedSince = undefined;
        last = report;
        await i.onPoll?.({ resultFiles: report.files, logTail: report.logTail, elapsedMs: took() });
        if (report.state.kind === 'exited') {
            return report.files.length === 0 ? infra('no_result_file', { exitCode: report.state.code, logTail: report.logTail }) : { outcome: 'finished', exitCode: report.state.code, resultFiles: report.files, logTail: report.logTail, durationMs: took() };
        }
        if (report.state.kind === 'dead') {
            return report.files.length === 0 ? infra('no_result_file', { logTail: report.logTail }) : { outcome: 'crashed', resultFiles: report.files, logTail: report.logTail, durationMs: took() };
        }
    }
    // The shard's cap, or a cancel: stop the command and its children, then read what finished once more.
    const cancelled = !!i.signal?.aborted;
    const killed = await i.env.exec(i.claimId, { stepId: `${i.key}:kill`, command: killScript(dir), timeoutMs: POLL_TIMEOUT_MS, ...where });
    // A runner that ignored TERM and KILL (or a kill nobody answered) is still running: the caller must not start another command on this claim.
    const survived = !(answered(killed) && killed.exitCode === 0 && !killed.stdout.includes(SURVIVOR));
    const final = await i.env.exec(i.claimId, { stepId: `${i.key}:poll:final`, command: pollScript(dir, cwd, i.resultsGlob), timeoutMs: POLL_TIMEOUT_MS, ...where });
    const report = (answered(final) && final.exitCode === 0 ? parseReport(final.stdout) : undefined) ?? last;
    return { outcome: cancelled ? 'cancelled' : 'timeout', resultFiles: report?.files ?? [], logTail: report?.logTail ?? '', durationMs: took(), ...(survived ? { survived: true as const } : {}) };
}

const answered = (r: StepResult | EnvError): r is StepResult => 'transport' in r && r.transport === 'ok';

/** The cell answered, but the poll could not run in a container that is there. */
const refused = (r: StepResult | EnvError): boolean => answered(r) && r.exitCode > 0 && !NOT_REFUSALS.includes(r.exitCode);

interface Report {
    state: { kind: 'running' } | { kind: 'dead' } | { kind: 'exited'; code: number };
    files: string[];
    logTail: string;
}

function parseReport(stdout: string): Report | undefined {
    const lines = stdout.split('\n');
    const first = lines[0]?.startsWith('state=') ? lines[0].slice('state='.length).trim() : undefined;
    if (!first) return undefined;
    let state: Report['state'];
    if (first === POLL_STATES.running) state = { kind: 'running' };
    else if (first === POLL_STATES.dead) state = { kind: 'dead' };
    else if (first.startsWith(POLL_STATES.exited) && /^\d{1,3}$/.test(first.slice(POLL_STATES.exited.length))) state = { kind: 'exited', code: Number(first.slice(POLL_STATES.exited.length)) };
    else return undefined;
    const files: string[] = [];
    let i = 1;
    for (; i < lines.length && lines[i] !== 'log:'; i++) if (lines[i].startsWith('file=')) files.push(lines[i].slice('file='.length));
    return { state, files, logTail: lines.slice(i + 1).join('\n') };
}

/**
 * Starts the command once: the marker file, created or found in one step (`set -C`), makes a second start (a replay, a
 * retried step) do nothing, and so does the kill script's, when it comes before a start still on its way. The command
 * text goes through a quoted heredoc, so no character of it is read by the shell that writes it.
 */
function startScript(dir: string, cwd: string, command: string, env: Record<string, string>, privateRun = false): string {
    const tag = `KODUS_SUITE_${createHash('sha256').update(command).digest('hex').slice(0, 16)}`;
    const exports = Object.entries(env).map(([k, v]) => `export ${k}=${quote(v)}`);
    const body = [...exports, command].join('\n');
    if (body.includes(tag)) throw new Error('the suite command contains its own end marker');
    return [
        `D=${quote(dir)}`,
        'mkdir -p "$D" || exit 1',
        `if ${CLAIM_START}; then`,
        `  cat > "$D/cmd.sh" <<'${tag}'`,
        body,
        tag,
        `  nohup sh -c 'cd "$1" && sh "$2"; echo $? > "$3/exit"' sh ${quote(cwd)} "$D/cmd.sh" "$D" > ${privateRun ? '/dev/null' : '"$D/log"'} 2>&1 < /dev/null &`,
        '  echo $! > "$D/pid"',
        // No marker and none made: the subshell could not start (the container's task cap), so nothing runs.
        'elif [ ! -e "$D/started" ]; then exit 1',
        'fi',
    ].join('\n');
}

/** Creates the start marker; fails when it is already there. The subshell keeps `set -C` to this one file. */
const CLAIM_START = '( set -C; : > "$D/started" ) 2>/dev/null';

/** First line the state, then one `file=` line per result file, then `log:` and the tail of the log. */
function pollScript(dir: string, cwd: string, glob: string): string {
    return [
        `D=${quote(dir)}`,
        'alive() { [ -e "$D/pid" ] && kill -0 "$(cat "$D/pid")" 2>/dev/null; }',
        'if [ -e "$D/exit" ]; then echo "state=exited:$(cat "$D/exit")"',
        'elif alive; then echo state=running',
        'elif [ -e "$D/exit" ]; then echo "state=exited:$(cat "$D/exit")"',
        'else echo state=dead; fi',
        `cd ${quote(cwd)} 2>/dev/null && for f in ${glob}; do [ -e "$f" ] && echo "file=$f"; done`,
        'echo log:',
        `tail -c ${LOG_TAIL_BYTES} "$D/log" 2>/dev/null`,
        'exit 0',
    ].join('\n');
}

/** What the kill script prints when something it was to stop is still running (or could not be looked for). */
export const SURVIVOR = 'survivor';

/**
 * Stops the command and everything it started: TERM to the whole tree, a few seconds to leave, then KILL to the tree as it is
 * then (children forked meanwhile included), and a last look. It prints `survivor` when a process of the tree is still alive, or
 * when the tree cannot be walked at all (neither `pgrep` nor `/proc`: busybox and slim images); it then still kills the main
 * process. A start that began but never wrote its pid is a survivor too. Nothing is killed once the command's `exit` file exists
 * (it finished, and its pid may belong to someone else by now).
 * The tree is every process the suite command started, background services a recipe's command launches included.
 */
export function killScript(dir: string, procDir = '/proc'): string {
    return [
        `D=${quote(dir)}`,
        // A start whose answer was lost may not have run yet: with its marker taken here it starts nothing when it does.
        `[ -e "$D/pid" ] || { mkdir -p "$D" 2>/dev/null && ${CLAIM_START} && exit 0; }`,
        // The marker is the start's, which writes the pid a moment later.
        'n=0; while [ ! -s "$D/pid" ] && [ "$n" -lt 5 ]; do sleep 1; n=$((n+1)); done',
        '[ -e "$D/exit" ] && exit 0',
        `[ -s "$D/pid" ] || { echo ${SURVIVOR}; exit 0; }`,
        `PROC=${quote(procDir)}`,
        'ROOT=$(cat "$D/pid")',
        // The children of a pid: pgrep when there is one, else a scan of /proc (the parent is the field after the state, past the last ")" of the stat line).
        'has_proc() { set -- "$PROC"/[0-9]*/stat; [ -r "$1" ]; }',
        'kids() {',
        '  if command -v pgrep >/dev/null 2>&1; then pgrep -P "$1" 2>/dev/null; return; fi',
        '  for s in "$PROC"/[0-9]*/stat; do',
        '    [ -r "$s" ] || continue',
        '    read -r line < "$s" 2>/dev/null || continue',
        '    rest=${line##*) }; set -- "$1" $rest',
        '    if [ "$3" = "$1" ]; then p=${s#"$PROC"/}; echo "${p%/stat}"; fi',
        '  done',
        '}',
        'tree() { echo "$1"; for c in $(kids "$1"); do tree "$c"; done; }',
        'signal() { for p in $ALL; do kill -"$1" "$p" 2>/dev/null; done; }',
        'alive() { for p in $ALL; do kill -0 "$p" 2>/dev/null && return 0; done; return 1; }',
        'if ! command -v pgrep >/dev/null 2>&1 && ! has_proc; then kill -KILL "$ROOT" 2>/dev/null; echo ' + SURVIVOR + '; exit 0; fi',
        'ALL=$(tree "$ROOT")',
        'signal TERM',
        'n=0; while alive && [ "$n" -lt 5 ]; do sleep 1; n=$((n+1)); done',
        'if alive; then',
        '  MORE=""; for r in $ALL; do if kill -0 "$r" 2>/dev/null; then MORE="$MORE $(tree "$r")"; fi; done',
        '  ALL="$ALL $MORE"',
        '  signal KILL; sleep 1',
        'fi',
        'if alive; then echo ' + SURVIVOR + '; fi',
        'exit 0',
    ].join('\n');
}
