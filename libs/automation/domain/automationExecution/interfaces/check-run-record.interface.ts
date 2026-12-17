import type { CheckConclusion } from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';

/**
 * The platform check of a PR review, kept in `dataExecution.checkRun` from
 * the moment it is created. When the run's own conclusion does not reach the
 * platform, the stale-review watchdog posts it from here.
 */
export interface CheckRunRecord {
    id: string | number;
    headSha?: string;
    repository: { owner: string; name: string };
    /** What the run decided to post, so a retry posts the same thing. */
    conclusion?: CheckConclusion;
    output?: { title: string; summary: string };
    /** Set once the platform accepted the conclusion. */
    concludedAt?: string;
    /** `platform`: found already concluded there, so nothing was posted. */
    concludedBy?: 'pipeline' | 'watchdog' | 'platform';
    /** Failed watchdog attempts to post the conclusion. */
    sweepAttempts?: number;
}

export interface UnconcludedCheckFilter {
    /** Rows created before this are no longer retried. */
    createdAfter: Date;
    /** Rows last written after this are left to settle. */
    settledBefore: Date;
    maxAttempts: number;
    limit: number;
}
