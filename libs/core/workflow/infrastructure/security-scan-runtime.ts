/**
 * Deep-scan worker runtime: the parent process owns AMQP and the ECS
 * health probe; one long-lived child process (the slice host) runs every
 * slice this worker holds, side by side. Constants shared by the
 * consumer, the inbox claim, and the worker entry.
 */

export const SECURITY_SCAN_JOB_QUEUE = 'workflow.jobs.security_scan.queue';

/** Set on the slice host child; the parent sends it slices over IPC. */
export const SECURITY_SCAN_SLICE_HOST_ENV = 'SECURITY_SCAN_SLICE_HOST';

export function isSecurityScanSliceProcess(
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    return env[SECURITY_SCAN_SLICE_HOST_ENV] === '1';
}

/** The deep scan worker's consumer process, not its slice host. */
export function isSecurityScanParent(
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    return (
        env.WORKER_ROLE?.toLowerCase() === 'security-scan' &&
        !isSecurityScanSliceProcess(env)
    );
}

/**
 * How long a PROCESSING inbox row can sit without a heartbeat before
 * another worker may steal it. The parent heartbeats while the child
 * runs, so a live slice is never stolen; a dead parent is stealable in
 * minutes instead of the previous 45.
 */
export const SECURITY_SCAN_CLAIM_TIMEOUT_MINUTES = 3;

/** Parent refreshes lockedAt this often while the child is running. */
export const SECURITY_SCAN_CLAIM_HEARTBEAT_MS = 30_000;

/**
 * Abort the child only after this long without a successful heartbeat.
 * Shorter than the 3 min steal window so we stop before another worker
 * takes the claim; longer than one Postgres blip.
 */
export const SECURITY_SCAN_HEARTBEAT_STALE_MS = 2 * 60 * 1000;

/**
 * Slice result when it was preempted (SIGTERM / lost claim). sysexits
 * EX_TEMPFAIL, so the parent requeues instead of writing job FAILED.
 */
export const SECURITY_SCAN_SLICE_EXIT_PREEMPTED = 75;

/**
 * Slice result when the host it ran in died under it (sysexits
 * EX_SOFTWARE). The slice goes back to its queue: the scan goes on from
 * its last unit, and the slice runs alone next time (slice runner).
 */
export const SECURITY_SCAN_SLICE_EXIT_HOST_LOST = 70;

export { CLAIM_CONFLICT_REQUEUE_DELAY_MS } from '../domain/errors/claim-conflict.error';

/**
 * Parent-side ceiling on waiting for the child. The router already cuts
 * the slice at 34 min; this is a backstop so a lost 'exit' cannot hold
 * the AMQP delivery until x-consumer-timeout (40 min).
 */
export const SECURITY_SCAN_PARENT_WAIT_MS = 36 * 60 * 1000;

/**
 * How long a slice waits for a host with room before it goes back to its
 * queue. The wait holds the same AMQP delivery as the slice after it, so
 * both together stay under x-consumer-timeout.
 */
export const SECURITY_SCAN_ADMIT_WAIT_MS = 3 * 60 * 1000;
