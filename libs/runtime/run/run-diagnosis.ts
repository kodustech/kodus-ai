import type { BrowserRefusal } from '@libs/runtime/contracts/enums';

import { BROWSER_REFUSAL_WORDS } from './browser-refusal-words';
import type { RunBuildCache } from './run-projection';
import type { RunState } from './run-state';

// The Run's diagnosis: what ran, the verdict, WHY it ended that way, HOW to fix it, and how long each phase took,
// derived from what the projection already records (no new measurement). One writer (the publish step), read by the
// report, the `run.diagnosis` log line and the Run page. Plain words: a user or an operator reads these as they are.

/** The reasons the fleet gives up on a per-run host (apps/runtime/src/fleet/fleet-store.ts HOST_FAILURES; its spec keeps this list whole). */
export const DIAGNOSIS_HOST_FAILURES = ['pool_gone', 'template_missing', 'token_refused', 'provider_refused', 'provider_unavailable', 'registration_timeout', 'host_lost', 'template_failed', 'cell_crashloop', 'account_too_small'] as const;
export type DiagnosisHostFailure = (typeof DIAGNOSIS_HOST_FAILURES)[number];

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

export const DIAGNOSIS_NOTE_CODES = ['cache_import_error', 'cache_export_failed', 'cold_build_evicted', 'slow_build'] as const;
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
    uncovered?: Array<{ reason: string; inconclusiveCause?: string; browserRefusal?: BrowserRefusal; probeNotSent?: string }>;
    bootFailure?: { signature: string; title: string; errorLine?: string };
    timeoutCause?: 'capacity' | 'approval_expired' | 'ran_too_long';
    errorCause?: string;
    budgetCause?: string;
    providerQuota?: { resetsAt?: string };
    prEgressDenied?: { hosts: string[] };
}

const minutes = (ms: number) => {
    const m = Math.round(ms / 60_000);
    return m < 1 ? `${Math.max(1, Math.round(ms / 1000))} seconds` : `${m} ${m === 1 ? 'minute' : 'minutes'}`;
};

const HOST_TEXT: Record<DiagnosisHostFailure, { cause: string; fix: string }> = {
    pool_gone: { cause: 'the machine pool this Run was assigned to no longer exists', fix: 'Operator: restore or re-apply the pool, then run it again.' },
    template_missing: { cause: 'the environment has no prepared machine image, so no host could start from it', fix: "Run the environment's setup again, then run this pull request again." },
    token_refused: { cause: 'the new host could not enroll: the hub refused its enrollment token', fix: 'Operator: check the fleet and hub enrollment secrets match, then run it again.' },
    provider_refused: { cause: 'the machine provider refused to create the host (account, quota, credit or credentials)', fix: "Operator: check the provider account's quota, credit and credentials, then run it again." },
    provider_unavailable: { cause: 'the machine provider was unavailable when the host was requested', fix: 'Run it again; if it repeats, the operator should check the provider status.' },
    registration_timeout: { cause: 'the host was created but never connected to the hub in time', fix: "Run it again; if it repeats, the operator should read the host's boot log and check the hub is reachable from the pool's network." },
    host_lost: { cause: 'the host disappeared while the Run was using it', fix: 'Run it again; a new Run gets a new host.' },
    template_failed: { cause: "the environment's setup ended failed, so there was no image to start the host from", fix: "Fix the setup (the environment's page shows why), run it again, then run this pull request again." },
    cell_crashloop: { cause: 'the host enrolled, then its cell exited at start on every restart', fix: "Operator: read the cell's journal on the host (journalctl -u kodus-cell); a bad cell build or host image is the usual cause." },
    account_too_small: { cause: "the machine provider account cannot hold, awake at once, the machines of this size the work needs (a Run needs two: base and PR)", fix: 'Choose a smaller machine size for the environment, or the operator raises the provider account memory limit.' },
};

const hostReasonOf = (b: NonNullable<RunDiagnosisInput['bootFailure']>): DiagnosisHostFailure | undefined => {
    const text = `${b.errorLine ?? ''} ${b.title}`;
    return DIAGNOSIS_HOST_FAILURES.find((r) => new RegExp(`\\b${r}\\b`).test(text));
};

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
    if (i.buildCache?.some((c) => c.exported === 'failed')) notes.push({ code: 'cache_export_failed', cause: 'a build could not export its cache, so the next build starts cold', fix: 'Check the cache registry is writable from the cell (docs/runtime/build-cache.md).' });
    if (i.coldBuild) notes.push({ code: 'cold_build_evicted', cause: "the cell had evicted the environment's build state to free disk, so a build ran with no cache", fix: "Run the environment's setup again to restore its build state." });
    if (!importErr && slowest.ms >= 300_000) notes.push({ code: 'slow_build', cause: `the ${sideName(slowest.s)} image build took ${minutes(slowest.ms)}`, fix: "Open the Run's build steps to see the slowest step; a cached or smaller layer is the usual fix." });
    return notes;
};

type Core = Pick<RunDiagnosis, 'verdict' | 'cause' | 'causeText' | 'fix'>;

const coreOf = (i: RunDiagnosisInput): Core => {
    switch (i.state) {
        case 'no_regressions':
            return { verdict: 'Tested: no regression found', cause: 'tested', causeText: 'every check ran on both versions and behaved the same', fix: 'Nothing to fix.' };
        case 'regression':
            return { verdict: 'Tested: a regression was found', cause: 'tested', causeText: 'a check behaved differently on this pull request than on the base', fix: 'Fix the difference, or confirm it is intended, then run again.' };
        case 'partly_tested': {
            if (i.uncovered?.some((u) => u.inconclusiveCause === 'not_authenticated'))
                return { verdict: 'Partly tested', cause: 'not_authenticated', causeText: 'checks reached a login wall on both versions, so they proved nothing', fix: 'Declare a `roles:` block in the recipe so probes can sign in (docs/runtime/probe-roles.md), then run again.' };
            const notPlayed = i.uncovered?.find((u) => u.inconclusiveCause === 'browser_not_played' && u.browserRefusal);
            if (notPlayed?.browserRefusal) {
                const words = BROWSER_REFUSAL_WORDS[notPlayed.browserRefusal];
                return { verdict: 'Partly tested', cause: 'browser_not_played', causeText: `the browser could not play a check: ${words.what.charAt(0).toLowerCase()}${words.what.slice(1)}`, fix: words.fix };
            }
            // The worker's own words (a role, the recipe's login or a given request it could not prepare): a field and a variable, never a value.
            const notSent = i.uncovered?.find((u) => u.inconclusiveCause === 'probe_not_sent' && u.probeNotSent);
            if (notSent?.probeNotSent)
                return { verdict: 'Partly tested', cause: 'probe_not_sent', causeText: `Kody could not prepare a check, so it never sent it: ${notSent.probeNotSent}`.slice(0, 400), fix: "Fix what it names in the environment's recipe (its login or roles) or in that service's variables, then run again." };
            if (i.uncovered?.some((u) => u.inconclusiveCause === 'route_not_served'))
                return { verdict: 'Partly tested', cause: 'route_not_served', causeText: 'main and this pull request both answered 404 or 405 to a route the changed code declares: the app Kody booted does not serve it', fix: "Set the environment up again; if it still answers 404 or 405, check that the recipe's start command boots this app at its current main." };
            if (i.prEgressDenied) return { verdict: 'Partly tested', cause: 'pr_egress_denied', causeText: `this pull request did not boot because the egress proxy denied it ${i.prEgressDenied.hosts.join(', ')}`, fix: 'Approve those hosts for the repository, then run again.' };
            return { verdict: 'Partly tested', cause: 'partly_tested', causeText: 'some entry points had no check or no conclusive result', fix: "Open the Run's uncovered list: each entry says why and what to add." };
        }
        case 'nothing_to_test':
            return { verdict: 'Nothing to test', cause: 'nothing_to_test', causeText: 'the pull request changes nothing that runs', fix: 'Nothing to fix.' };
        case 'could_not_boot': {
            const b = i.bootFailure;
            if (b?.errorLine?.startsWith(SETUP_FAILED) || b?.title.startsWith(SETUP_FAILED)) return { verdict: 'Could not test: the environment setup failed', cause: 'setup_failed', causeText: HOST_TEXT.template_failed.cause, fix: HOST_TEXT.template_failed.fix };
            if (b?.signature === 'host_unavailable') {
                const r = hostReasonOf(b);
                if (r) return { verdict: 'Could not test: the host did not start', cause: `host_${r}`, causeText: HOST_TEXT[r].cause, fix: HOST_TEXT[r].fix };
                return { verdict: 'Could not test: the host did not start', cause: 'host_unavailable', causeText: 'the host this Run asked for did not start or did not connect in time', fix: 'Run it again: a new Run asks for a new host.' };
            }
            if (b?.signature === 'environment_not_prepared') return { verdict: 'Could not test: the environment is not prepared', cause: 'needs_setup', causeText: 'the cell holds no prepared image of the environment', fix: "Run the environment's setup, then run again." };
            return { verdict: 'Could not test: the app did not boot', cause: 'boot_failed', causeText: b ? `${b.title}${b.errorLine ? `: ${b.errorLine}` : ''}` : 'the app did not boot', fix: "Fix the boot failure the Run's blocker card names (it shows the line and the fix), then run again." };
        }
        case 'timed_out':
            if (i.timeoutCause === 'capacity') return { verdict: 'Could not test: waited too long for a machine', cause: 'capacity_timeout', causeText: `no machine was free for ${i.capacityWaitMs !== undefined ? minutes(i.capacityWaitMs) : 'the whole wait limit'}`, fix: 'Run it again when fewer Runs are active; the operator can raise the pool size or the per-organization cap.' };
            if (i.timeoutCause === 'approval_expired') return { verdict: 'Not tested: approval expired', cause: 'approval_expired', causeText: 'a maintainer did not approve the fork pull request in time', fix: 'A maintainer approves the Run, or ask Kody to run again.' };
            return { verdict: 'Could not finish: the Run ran too long', cause: 'ran_too_long', causeText: 'the Run exceeded its time limit', fix: 'Open the phase bar to see which phase took the time; a slow build or a long suite is the usual cause.' };
        case 'errored':
            if (i.providerQuota) return { verdict: 'Could not finish: the model provider is out of quota', cause: 'errored', causeText: `your model provider ran out of quota${i.providerQuota.resetsAt ? ` until ${i.providerQuota.resetsAt}` : ''}`, fix: 'Raise the provider quota or wait for it to reset, then run again.' };
            if (i.budgetCause) return { verdict: 'Could not finish: a budget was spent', cause: 'errored', causeText: `the ${i.budgetCause.replace(/_/g, ' ')} budget was spent`, fix: 'Raise the budget in the Runtime settings, then run again.' };
            return { verdict: 'Could not finish: the Run errored', cause: 'errored', causeText: `the Run stopped on an internal error${i.errorCause ? ` (${i.errorCause.replace(/_/g, ' ')})` : ''}`, fix: 'Run it again; if it repeats, the operator should read the Run trace.' };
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
        notes: notesOf(input).map((n) => ({ code: n.code, cause: cut(n.cause, TEXT_MAX), fix: cut(n.fix, TEXT_MAX) })),
    };
}
