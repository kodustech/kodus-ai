import type { EnvironmentSetupBlocker, EnvironmentSetupRecord } from '@libs/runtime/run';

/**
 * Why a setup's record says `setting_up` while no workflow runs it any more, so nothing will end it:
 * - `cancelled`: its workflow was cancelled (an admission cancelled, an operator); a cancelled workflow runs no step,
 *   so it cannot save its own end;
 * - `failed`: its workflow ended in an error, or past its recovery attempts, before the setup saved its end;
 * - `orphaned`: its workflow belongs to a release no live worker runs (the worker was replaced mid-setup by a deploy);
 * - `lost`: no workflow is known for it any more.
 * - `turn_timeout`: it waited past SETUP_TURN_MAX_WAIT_MS for an earlier setup of its environment to end
 *   (written by the workflow itself, through its journal, and never over that earlier setup's record while it runs).
 */
export type StrandedSetupCause = 'cancelled' | 'failed' | 'orphaned' | 'lost' | 'turn_timeout';

const WORDS: Record<StrandedSetupCause, string> = {
    cancelled: 'The setup was cancelled before it finished. Set up the environment again.',
    failed: 'The setup stopped on an internal error before it finished. Set up the environment again.',
    orphaned: 'Kodus was updated while this setup ran, and it did not finish. Set up the environment again.',
    lost: 'The setup stopped answering before it finished. Set up the environment again.',
    turn_timeout: 'An earlier setup of this environment did not end in time, so this one never started. Set up the environment again.',
};

/** The blocker a setup that ended this way carries: a platform cause, never the recipe's (no learning, no repair). */
export function strandedSetupBlocker(cause: StrandedSetupCause, at: string): EnvironmentSetupBlocker {
    return { kind: 'platform', signature: `setup:${cause}`, message: WORDS[cause], at };
}

/** The same blocker without its time, as the workflow's journal takes one (it stamps it). */
export function strandedSetupBlockerOf(cause: StrandedSetupCause): { kind: 'platform'; signature: string; message: string } {
    return { kind: 'platform', signature: `setup:${cause}`, message: WORDS[cause] };
}

/**
 * The record of a setup that no workflow will end, ended blocked at `at`: its running steps failed, the cause as its
 * blocker. Never `active`: what it booted (if anything) was never checked, so no Run may boot from it.
 */
export function endStrandedSetup(rec: EnvironmentSetupRecord, cause: StrandedSetupCause, at: string): EnvironmentSetupRecord {
    const ended = JSON.parse(JSON.stringify(rec)) as EnvironmentSetupRecord;
    for (const s of ended.steps) {
        if (s.state !== 'running') continue;
        s.state = 'failed';
        s.finishedAt = at;
        const ms = Date.parse(at) - Date.parse(s.startedAt);
        if (Number.isFinite(ms) && ms >= 0) s.durationMs = ms;
    }
    ended.blockers = [...ended.blockers, strandedSetupBlocker(cause, at)];
    ended.state = 'blocked';
    ended.finishedAt = at;
    ended.updatedAt = at;
    return ended;
}
