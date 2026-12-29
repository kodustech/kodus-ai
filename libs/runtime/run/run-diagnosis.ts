import { LARGER_MACHINE_SIGNATURES } from '@libs/runtime/contracts/blocker-signatures';
import type { BrowserRefusal } from '@libs/runtime/contracts/enums';

import { BROWSER_REFUSAL_WORDS } from './browser-refusal-words';
import { DIAGNOSIS_HOST_FAILURES, HOST_FAILURE_WORDS, hostFailureOfText, UNKNOWN_HOST_FAILURE_WORDS } from './host-failure-words';
import type { RunBuildCache } from './run-projection';
import type { RunState } from './run-state';
import { comparedNothing, isToConfirmCheck, isUnreachableOnlyCheck, NOTHING_TESTED_LABEL, REVIEW_AS_CODE_LABEL, TO_CONFIRM_LABEL } from './tested-entry-points';

// The Run's diagnosis: what ran, the verdict, WHY it ended that way, HOW to fix it, and how long each phase took,
// derived from what the projection already records (no new measurement). One writer (the publish step), read by the
// report, the `run.diagnosis` log line and the Run page. Plain words: a user or an operator reads these as they are.

export { DIAGNOSIS_HOST_FAILURES, type DiagnosisHostFailure } from './host-failure-words';

const SETUP_FAILED = "the environment's setup failed";

export const DIAGNOSIS_CAUSES = [
    'tested',
    'partly_tested',
    'not_authenticated',
    'browser_not_played',
    'probe_not_sent',
    'route_not_served',
    'pr_egress_denied',
    'nothing_to_test',
    'capacity_timeout',
    'approval_expired',
    'ran_too_long',
    'host_unavailable',
    ...DIAGNOSIS_HOST_FAILURES.map((r) => `host_${r}` as const),
    'setup_failed',
    'boot_failed',
    'out_of_memory',
    'needs_setup',
    'errored',
    'cancelled',
    'superseded',
    'skipped',
    'halted',
    'awaiting_approval',
    'running',
] as const;
export type DiagnosisCause = (typeof DIAGNOSIS_CAUSES)[number];

export const DIAGNOSIS_NOTE_CODES = ['cache_import_error', 'cache_export_failed', 'cold_build_evicted', 'slow_build', 'accounts_not_delivered'] as const;
export type DiagnosisNoteCode = (typeof DIAGNOSIS_NOTE_CODES)[number];

export interface RunDiagnosisPhases {
    /** Waiting for room or a host before anything started. */
    queueMs?: number;
    /** Host start and the boot work other than image builds. */
    hostBootMs?: number;
    /** Environment image builds, both sides summed. */
    buildMs?: number;
    /** From both sides ready until the report was built: planning, replay, the gate. */
    proofMs?: number;
}

export interface RunDiagnosis {
    verdict: string;
    cause: DiagnosisCause;
    causeText: string;
    fix: string;
    phases: RunDiagnosisPhases;
    /** Things that cost time or may cost it again, whatever the verdict. */
    notes: Array<{ code: DiagnosisNoteCode; cause: string; fix: string }>;
}

export interface RunDiagnosisInput {
    state: RunState;
    verdictState?: string;
    requestedAt: string;
    bootingAt?: string;
    /** When the Run's report was built (the end of the proof phase). */
    endedAt?: string;
    capacityWaitMs?: number;
    bootMs?: number;
    phaseMs?: { boot: number; apply: number };
    bootTiming?: Partial<Record<'base' | 'pr', { buildMs?: number }>>;
    buildCache?: Array<Pick<RunBuildCache, 'side' | 'imported' | 'exported'>>;
    coldBuild?: { side: 'base' | 'pr' };
    /** The environment's test accounts the Run's machines could not receive (their names, never a value). */
    undeliveredAccounts?: string[];
    uncovered?: Array<{ reason: string; noProbeCause?: string; declinedCause?: string; notBootedService?: string; inconclusiveCause?: string; browserRefusal?: BrowserRefusal; probeNotSent?: string; refusedRole?: string }>;
    /** The projection's boot failure: a host failure's words are its message, which lands in logTail (no "error" in it, so no errorLine). */
    bootFailure?: { side?: 'base' | 'pr'; signature: string; title: string; errorLine?: string; logTail?: string[] };
    timeoutCause?: 'capacity' | 'approval_expired' | 'ran_too_long';
    errorCause?: string;
    budgetCause?: string;
    providerQuota?: { resetsAt?: string };
    prEgressDenied?: { hosts: string[] };
    /**
     * How many of the PR's entry points the Run compared (tested-entry-points.ts): at 0 a partly tested Run reads
     * "Nothing tested", as its check and its chip do. Absent: unknown, so "Partly tested".
     */
    testedEntryPoints?: number;
    /**
     * The Run's published check: a partly tested one titled for a code review (isUnreachableOnlyCheck) reads "Review as
     * code", as its check and its chip do. Absent: read from the state alone.
     */
    check?: { conclusion: string; title: string };
}

const minutes = (ms: number) => {
    const m = Math.round(ms / 60_000);
    return m < 1 ? `${Math.max(1, Math.round(ms / 1000))} seconds` : `${m} ${m === 1 ? 'minute' : 'minutes'}`;
};

const hostReasonOf = (b: NonNullable<RunDiagnosisInput['bootFailure']>) => hostFailureOfText([b.errorLine ?? '', b.title, ...(b.logTail ?? [])].join(' '));

const phasesOf = (i: RunDiagnosisInput): RunDiagnosisPhases => {
    const out: RunDiagnosisPhases = {};
    // The queue is everything before the machines' clock starts: the worker's own Run queue and the wait for room. `bootingAt`
    // is moved to the moment both sides had room (run-orchestrator.ts bootSides), so requested to bootingAt is the whole of it;
    // `capacityWaitMs` alone left out the Run queue (dev QA 2026-12-11: 2 min shown for a 33 min wait the timeline showed).
    const queued = i.bootingAt ? Date.parse(i.bootingAt) - Date.parse(i.requestedAt) : NaN;
    if (Number.isFinite(queued) && queued >= 0) out.queueMs = Math.max(queued, i.capacityWaitMs ?? 0);
    else if (i.capacityWaitMs !== undefined) out.queueMs = i.capacityWaitMs;
    const build = (['base', 'pr'] as const).reduce((s, side) => s + (i.bootTiming?.[side]?.buildMs ?? 0), 0);
    const booted = i.phaseMs ? i.phaseMs.boot + i.phaseMs.apply : undefined;
    if (build > 0) out.buildMs = build;
    if (booted !== undefined) out.hostBootMs = Math.max(0, booted - build);
    const start = i.bootingAt ? Date.parse(i.bootingAt) : NaN;
    const end = i.endedAt ? Date.parse(i.endedAt) : NaN;
    if (i.bootMs !== undefined && Number.isFinite(start) && Number.isFinite(end)) out.proofMs = Math.max(0, end - (start + i.bootMs));
    return out;
};

/** The accounts the environment has and this installation could not give its test machines. Asking for an account, or for its value, would be wrong: they exist. */
export const undeliveredOf = (i: { undeliveredAccounts?: string[] }): { causeText: string; fix: string } | undefined => {
    const names = i.undeliveredAccounts ?? [];
    if (!names.length) return undefined;
    const one = names.length === 1;
    return {
        causeText: `the test ${one ? 'account' : 'accounts'} ${names.slice(0, 8).map((a) => `"${a}"`).join(', ')} could not reach the test machines, so nothing was tested signed in as ${one ? 'it' : 'them'}`,
        fix: 'Nothing in the pull request causes it: this installation does not deliver secrets to its test machines yet (docs/runtime/sandbox.md, "Secrets: OpenBao").',
    };
};

/** What stopped a check is an account the machines never got: a wall no account was sent to, a declined login, or a probe that names one of them. */
export const stoppedByUndelivered = (u: { reason?: string; noProbeCause?: string; declinedCause?: string; inconclusiveCause?: string; probeNotSent?: string; refusedRole?: string }, accounts: readonly string[] | undefined): boolean =>
    !!accounts?.length &&
    ((u.inconclusiveCause === 'not_authenticated' && !u.refusedRole) ||
        (u.inconclusiveCause === 'probe_not_sent' && accounts.some((a) => !!u.probeNotSent?.includes(`"${a}"`))) ||
        (u.reason === 'no_probe' && u.noProbeCause === 'planner_declined' && u.declinedCause === 'needs_login'));

/** Every entry point the planner declined carries the closed cause needs_login (a mix has more than one fix, so it keeps the generic one). */
export const allNeedLogin = (declined: ReadonlyArray<{ declinedCause?: string }>): boolean => declined.length > 0 && declined.every((u) => u.declinedCause === 'needs_login');

const sideName = (s: 'base' | 'pr') => (s === 'pr' ? 'PR' : 'base');

const notesOf = (i: RunDiagnosisInput): RunDiagnosis['notes'] => {
    const notes: RunDiagnosis['notes'] = [];
    const slowest = (['base', 'pr'] as const).map((s) => ({ s, ms: i.bootTiming?.[s]?.buildMs ?? 0 })).sort((a, b) => b.ms - a.ms)[0];
    const importErr = i.buildCache?.find((c) => c.imported === 'error');
    if (importErr) {
        const took = slowest.ms > 0 ? ` and the ${sideName(slowest.s)} build took ${minutes(slowest.ms)}` : '';
        notes.push({
            code: 'cache_import_error',
            cause: `the ${sideName(importErr.side)} build could not import its build cache (it errored, so the build ran without it)${took}`,
            fix: "Check that the cell can reach the build cache registry and holds valid credentials (docs/runtime/build-cache.md, 'Signals'); the next build is cold until an export lands.",
        });
    }
    if (i.buildCache?.some((c) => c.exported === 'failed')) notes.push({ code: 'cache_export_failed', cause: 'a build could not export its cache, so the next build starts cold', fix: "Nothing to change on your side: the cache is Kodus's, and the next setup of the default branch saves it again." });
    if (i.coldBuild) notes.push({ code: 'cold_build_evicted', cause: "the cell had evicted the environment's build state to free disk, so a build ran with no cache", fix: "Run the environment's setup again to restore its build state." });
    if (!importErr && slowest.ms >= 300_000) notes.push({ code: 'slow_build', cause: `the ${sideName(slowest.s)} image build took ${minutes(slowest.ms)}`, fix: "Open the Run's build steps to see the slowest step; a cached or smaller layer is the usual fix." });
    const undelivered = undeliveredOf(i);
    if (undelivered) notes.push({ code: 'accounts_not_delivered', cause: undelivered.causeText, fix: undelivered.fix });
    return notes;
};

const HOST_VERDICT = 'Could not test: the machine did not start';

type Core = Pick<RunDiagnosis, 'verdict' | 'cause' | 'causeText' | 'fix'>;

/**
 * A side killed for its memory (LARGER_MACHINE_SIGNATURES): the same code needs a larger machine, so running it again
 * on this one fails the same way. The Run page and the environment's blocker card both offer the next size in one click.
 */
const outOfMemoryOf = (b: RunDiagnosisInput['bootFailure']): Pick<Core, 'cause' | 'causeText' | 'fix'> | undefined => {
    if (!b || !LARGER_MACHINE_SIGNATURES.has(b.signature)) return undefined;
    const who = b.side === 'pr' ? 'this pull request' : b.side === 'base' ? 'the base' : 'the app';
    return {
        cause: 'out_of_memory',
        causeText: `${who} did not boot: ${b.title.charAt(0).toLowerCase()}${b.title.slice(1)}`,
        fix: "Give the environment the next machine size (Run the setup on the next size, on this page or in the environment's Machine size), let its setup finish, then run again.",
    };
};

const coreOf = (i: RunDiagnosisInput): Core => {
    switch (i.state) {
        case 'no_regressions':
            return { verdict: 'Tested: no regression found', cause: 'tested', causeText: 'every check ran on both versions and behaved the same', fix: 'Nothing to fix.' };
        case 'regression':
            return { verdict: 'Tested: a regression was found', cause: 'tested', causeText: 'a check behaved differently on this pull request than on the base', fix: 'Fix the difference, or confirm it is intended, then run again.' };
        case 'partly_tested': {
            // The check's and the chip's words (comparedNothing): a cause keeps its code, only the verdict says nothing was compared.
            // Only changes no request reaches are left: the check is neutral and asks for a code review, not a rerun.
            if (isUnreachableOnlyCheck(i.state, i.check))
                return { verdict: REVIEW_AS_CODE_LABEL, cause: 'partly_tested', causeText: 'no request reaches the changes left untested, so no check could run them on either version', fix: "Review those changes as code: the Run's uncovered list names each one. Running again changes nothing." };
            // Everything was tested: what is left is a person's word on the changes, not a check.
            if (isToConfirmCheck(i.state, i.check))
                return { verdict: TO_CONFIRM_LABEL, cause: 'tested', causeText: 'every check ran on both versions, and what differs reads as a change this pull request means to make', fix: 'Confirm each change is the one you want; nothing needs to run again.' };
            const nothing = comparedNothing(i.state, i.testedEntryPoints);
            const partly = nothing ? NOTHING_TESTED_LABEL : 'Partly tested';
            const walled = i.uncovered?.find((u) => u.inconclusiveCause === 'not_authenticated');
            if (walled?.refusedRole)
                return { verdict: partly, cause: 'not_authenticated', causeText: `the \`${walled.refusedRole}\` test account was sent and refused, so the changed code never ran`, fix: `Check the \`${walled.refusedRole}\` account under Test Accounts & Auth on the environment page: its token may have expired or not reach this route. Then run again.` };
            const undelivered = undeliveredOf(i);
            if (walled && undelivered) return { verdict: partly, cause: 'not_authenticated', ...undelivered };
            if (walled)
                return { verdict: partly, cause: 'not_authenticated', causeText: 'checks reached a login wall, so the changed code never ran and they proved nothing', fix: 'Add a Header / Token test account under Test Accounts & Auth on the environment page (an email and password account signs in Flows, not probes), or a `roles:` block in the setup file (docs/runtime/probe-roles.md), then run again.' };
            const notPlayed = i.uncovered?.find((u) => u.inconclusiveCause === 'browser_not_played' && u.browserRefusal);
            if (notPlayed?.browserRefusal) {
                const words = BROWSER_REFUSAL_WORDS[notPlayed.browserRefusal];
                return { verdict: partly, cause: 'browser_not_played', causeText: `the browser could not play a check: ${words.what.charAt(0).toLowerCase()}${words.what.slice(1)}`, fix: words.fix };
            }
            // The worker's own words (a role, the recipe's login or a given request it could not prepare): a field and a variable, never a value.
            const notSent = i.uncovered?.find((u) => u.inconclusiveCause === 'probe_not_sent' && u.probeNotSent);
            // The account it names is one the machines never got: the check is not the recipe's to fix.
            if (notSent?.probeNotSent && undelivered && stoppedByUndelivered(notSent, i.undeliveredAccounts))
                return { verdict: partly, cause: 'not_authenticated', ...undelivered };
            if (notSent?.probeNotSent)
                return { verdict: partly, cause: 'probe_not_sent', causeText: `Kody could not prepare a check, so it never sent it: ${notSent.probeNotSent}`.slice(0, 400), fix: "Fix what it names in the environment's recipe (its login or roles) or in that service's variables, then run again." };
            if (i.uncovered?.some((u) => u.inconclusiveCause === 'route_not_served'))
                return { verdict: partly, cause: 'route_not_served', causeText: 'main and this pull request both answered 404 or 405 to a route the changed code declares: the app Kody booted does not serve it', fix: "Set the environment up again; if it still answers 404 or 405, check that the recipe's start command boots this app at its current main." };
            // A PR that did not boot (its memory, or the egress proxy) never reached the changed code: that cause wins over a login.
            const oomPartly = outOfMemoryOf(i.bootFailure);
            if (oomPartly) return { verdict: partly, ...oomPartly };
            if (i.prEgressDenied) return { verdict: partly, cause: 'pr_egress_denied', causeText: `this pull request did not boot because the egress proxy denied it ${i.prEgressDenied.hosts.join(', ')}`, fix: 'Approve those hosts for the repository, then run again.' };
            // Nothing compared and every untested entry point is one the planner declined for a login: the fix is a test account, not a rerun.
            const declined = (i.uncovered ?? []).filter((u) => u.reason === 'no_probe' && u.noProbeCause === 'planner_declined');
            if (nothing && declined.length === (i.uncovered ?? []).length && allNeedLogin(declined)) {
                if (undelivered) return { verdict: partly, cause: 'not_authenticated', ...undelivered };
                return { verdict: partly, cause: 'not_authenticated', causeText: 'the requests that reach the changed code need a login and Kody had no test account it could use for them, so nothing could be tested', fix: 'Add or check a Header / Token test account under Test Accounts & Auth on the environment page (an email and password account signs in Flows, not probes), or a `roles:` block in the setup file (docs/runtime/probe-roles.md), then run again.' };
            }
            // A service name the report's schema checked: changed files of a compose service the environment does not boot.
            const notBooted = i.uncovered?.find((u) => u.reason === 'no_probe' && u.noProbeCause === 'service_not_booted' && u.notBootedService);
            if (notBooted?.notBootedService)
                return { verdict: partly, cause: 'partly_tested', causeText: `files of the \`${notBooted.notBootedService}\` service changed, and this environment does not boot it`, fix: 'Turn it on in the setup file (the compose profile that switches it off) to test it.' };
            // The Run's time ended with checks left: what was decided stands, and a rerun alone would end the same way.
            if (i.timeoutCause === 'ran_too_long')
                return { verdict: partly, cause: 'ran_too_long', causeText: 'the Run reached its time limit before every check played, so only the checks it finished are reported', fix: 'Open the phase bar to see which phase took the time; a slow boot or many browser checks are the usual cause.' };
            return { verdict: partly, cause: 'partly_tested', causeText: nothing ? 'no entry point of the pull request had a check that compared both versions' : 'some entry points had no check or no conclusive result', fix: "Open the Run's uncovered list: each entry says why and what to add." };
        }
        case 'nothing_to_test':
            return { verdict: 'Nothing to test', cause: 'nothing_to_test', causeText: 'the pull request changes nothing that runs', fix: 'Nothing to fix.' };
        case 'could_not_boot': {
            const b = i.bootFailure;
            if (b?.errorLine?.startsWith(SETUP_FAILED) || b?.title.startsWith(SETUP_FAILED) || b?.logTail?.some((l) => l.startsWith(SETUP_FAILED))) return { verdict: 'Could not test: the environment setup failed', cause: 'setup_failed', causeText: HOST_FAILURE_WORDS.template_failed.cause, fix: HOST_FAILURE_WORDS.template_failed.fix };
            if (b?.signature === 'host_unavailable') {
                const r = hostReasonOf(b);
                if (r) return { verdict: HOST_VERDICT, cause: `host_${r}`, causeText: HOST_FAILURE_WORDS[r].cause, fix: HOST_FAILURE_WORDS[r].fix };
                return { verdict: HOST_VERDICT, cause: 'host_unavailable', causeText: UNKNOWN_HOST_FAILURE_WORDS.cause, fix: UNKNOWN_HOST_FAILURE_WORDS.fix };
            }
            const oom = outOfMemoryOf(b);
            if (oom) return { verdict: 'Could not test: the machine ran out of memory', ...oom };
            if (b?.signature === 'environment_not_prepared') return { verdict: 'Could not test: the environment is not prepared', cause: 'needs_setup', causeText: 'the cell holds no prepared image of the environment', fix: "Run the environment's setup, then run again." };
            return { verdict: 'Could not test: the app did not boot', cause: 'boot_failed', causeText: b ? `${b.title}${b.errorLine ? `: ${b.errorLine}` : ''}` : 'the app did not boot', fix: "Fix the boot failure the Run's blocker card names (it shows the line and the fix), then run again." };
        }
        case 'timed_out':
            if (i.timeoutCause === 'capacity') return { verdict: 'Could not test: waited too long for a machine', cause: 'capacity_timeout', causeText: `no machine was free for ${i.capacityWaitMs !== undefined ? minutes(i.capacityWaitMs) : 'the whole wait limit'}`, fix: 'Nothing to change in the pull request: run it again in a few minutes, when fewer Runs are active.' };
            if (i.timeoutCause === 'approval_expired') return { verdict: 'Not tested: approval expired', cause: 'approval_expired', causeText: 'a maintainer did not approve the fork pull request in time', fix: 'A maintainer approves the Run, or ask Kody to run again.' };
            return { verdict: 'Could not finish: the Run ran too long', cause: 'ran_too_long', causeText: 'the Run exceeded its time limit', fix: 'Open the phase bar to see which phase took the time; a slow build or a long suite is the usual cause.' };
        case 'errored':
            if (i.providerQuota) return { verdict: 'Could not finish: the model provider is out of quota', cause: 'errored', causeText: `your model provider ran out of quota${i.providerQuota.resetsAt ? ` until ${i.providerQuota.resetsAt}` : ''}`, fix: 'Raise the provider quota or wait for it to reset, then run again.' };
            if (i.budgetCause) return { verdict: 'Could not finish: a budget was spent', cause: 'errored', causeText: `the ${i.budgetCause.replace(/_/g, ' ')} budget was spent`, fix: 'Raise the budget in the Runtime settings, then run again.' };
            return { verdict: 'Could not finish: the Run errored', cause: 'errored', causeText: `the Run stopped on an internal error${i.errorCause ? ` (${i.errorCause.replace(/_/g, ' ')})` : ''}`, fix: 'Nothing to change on your side: run it again. If it stops the same way, tell Kodus support.' };
        case 'cancelled':
            return { verdict: 'Cancelled', cause: 'cancelled', causeText: 'the Run was cancelled before it finished', fix: 'Run it again if you still want the result.' };
        case 'superseded':
            return { verdict: 'Superseded', cause: 'superseded', causeText: 'a newer commit replaced this Run', fix: "Read the newer Run's result." };
        case 'skipped':
            return { verdict: 'Skipped', cause: 'skipped', causeText: 'the Run was not started by its trigger rules', fix: "Ask `@kody proof` on the pull request, or change the repository's Runtime rules." };
        case 'halted':
            return { verdict: 'Halted', cause: 'halted', causeText: 'the Run stopped because a safety check fired', fix: 'An operator reads the Run trace before running it again.' };
        case 'awaiting_approval':
            return { verdict: 'Waiting for approval', cause: 'awaiting_approval', causeText: 'a fork pull request waits for a maintainer', fix: 'A maintainer approves the Run.' };
        default:
            return { verdict: 'Running', cause: 'running', causeText: 'the Run has not finished', fix: 'Nothing to fix.' };
    }
};

// The report schema's bounds (run-report.ts ReportDiagnosisSchema): the texts quote recorded lines and hosts of any length,
// and a report that fails its schema is not published, so every field is cut to fit here, at the one writer.
const TEXT_MAX = 400;
const VERDICT_MAX = 200;
const PHASE_MAX_MS = 86_400_000;
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const phaseMs = (ms: number | undefined) => (ms === undefined || !Number.isFinite(ms) ? undefined : Math.min(PHASE_MAX_MS, Math.max(0, Math.round(ms))));

/**
 * A PR boot the egress proxy stopped (bootFailure.deniedHosts, written by the worker's prBootDenied): the hosts the
 * check asks to approve, at most 5, each at most 253 characters. Never on a regression. The report's `prEgressDenied`
 * and the diagnosis read it from here, so the Run page and the report name the same cause as the check.
 */
export function prEgressDeniedOf(state: string, f: { side?: string; deniedHosts?: readonly string[] } | null | undefined): { hosts: string[] } | undefined {
    if (state === 'regression' || f?.side !== 'pr' || !f.deniedHosts?.length) return undefined;
    return { hosts: f.deniedHosts.slice(0, 5).map((h) => (h.length > 253 ? h.slice(0, 253) : h)) };
}

export function diagnoseRun(input: RunDiagnosisInput): RunDiagnosis {
    const core = coreOf(input);
    const phases: RunDiagnosisPhases = {};
    for (const [k, v] of Object.entries(phasesOf(input)) as Array<[keyof RunDiagnosisPhases, number | undefined]>) {
        const ms = phaseMs(v);
        if (ms !== undefined) phases[k] = ms;
    }
    return {
        verdict: cut(core.verdict, VERDICT_MAX),
        cause: core.cause,
        causeText: cut(core.causeText, TEXT_MAX),
        fix: cut(core.fix, TEXT_MAX),
        phases,
        notes: notesOf(input).filter((n) => n.cause !== core.causeText).map((n) => ({ code: n.code, cause: cut(n.cause, TEXT_MAX), fix: cut(n.fix, TEXT_MAX) })),
    };
}
