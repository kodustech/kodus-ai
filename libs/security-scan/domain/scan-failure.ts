/** A failure whose message is written for the person who ran the scan. */
export class ScanFailure extends Error {}

export const SCAN_NO_AREA_EXAMINED_MESSAGE =
    'The scan could not finish examining any area. Findings and coverage are preserved; run it again to retry failed or incomplete areas.';

export const SCAN_MAP_FAILED_MESSAGE =
    "Kody could not read the repository's code to map it. Run the scan again; if it keeps failing, contact support.";

export const SCAN_HEAD_UNREADABLE_MESSAGE =
    'Kody could not read which commit it checked out, so the scan cannot be tied to one. Run the scan again; if it keeps failing, contact support.';

export const SCAN_NO_PROGRESS_MESSAGE =
    'The scan made no progress in its time slice: preparing the repository took the whole slice. If it keeps happening, contact support.';

export const SCAN_CHECKOUT_TAMPERED_MESSAGE =
    'A reproduction test changed the repository checkout and it could not be put back, so the scan stopped instead of reading changed code. Run the scan again.';

export const SCAN_CHECKOUT_UNVERIFIED_MESSAGE =
    'After a reproduction test, the repository checkout could not be verified, so the scan stopped instead of reading code it could not vouch for. Run the scan again.';

export const SCAN_MOSTLY_FAILED_MESSAGE =
    'Most areas of the plan could not be examined, so the scan is not reported as complete. Findings and coverage are preserved; run it again to retry the failed areas.';

/**
 * The model provider stopped the scan: quota spent, key refused, or every
 * call failing. Says what the provider answered, so the fix is on the
 * customer's side (wait for the quota, raise it, or change the model).
 */
export function scanProviderStoppedMessage(stop: {
    category: string;
    status?: number;
    resetsAt?: string;
}): string {
    const what =
        stop.category === 'QUOTA_EXCEEDED' || stop.category === 'RATE_LIMIT'
            ? 'The model provider is refusing requests for this key (rate or usage limit).'
            : stop.category === 'AUTH_INVALID'
              ? 'The model provider refused the API key.'
              : stop.category === 'MODEL_NOT_FOUND' ||
                  stop.category === 'MODEL_ACCESS_DENIED'
                ? 'The model provider cannot serve this model for this key.'
                : stop.category === 'CONFIG_INVALID'
                  ? 'The model configuration for this key is invalid; check it in your BYOK settings.'
                  : 'The model provider failed every request for several areas in a row.';
    const detail = [
        stop.status !== undefined ? `HTTP ${stop.status}` : '',
        stop.resetsAt ? `limit resets at ${stop.resetsAt}` : '',
    ]
        .filter(Boolean)
        .join(', ');
    return `${what}${detail ? ` (${detail})` : ''} The scan stopped instead of spending the budget on areas it could not read. Findings so far are kept; run it again once the provider answers.`;
}
