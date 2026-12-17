import type { DeepScanPayload } from './events';

export function scanNotice(
    state: 'completed' | 'failed' | 'budget_reached',
    metadata: Record<string, unknown>,
) {
    const { scanId, repoName, scheduled, partial } =
        metadata as DeepScanPayload;
    const title =
        state === 'failed'
            ? 'Deep Scan failed'
            : state === 'budget_reached'
              ? 'Deep Scan reached its usage limit'
              : 'Deep Scan completed';
    const guidance =
        state === 'failed'
            ? 'Open the scan to see what stopped it before trying again.'
            : state === 'budget_reached'
              ? 'The scan stopped early. Review the available results and adjust the limit before running again.'
              : partial
                ? 'Some checks were incomplete. Review the coverage gaps in Kodus.'
                : 'The results are ready to review in Kodus.';
    return {
        title,
        repoName,
        guidance,
        scheduled,
        body: `${scheduled ? 'Scheduled scan' : 'Scan'} for ${repoName}. ${guidance}`,
        ctaUrl: '/deep-scan?scan=' + encodeURIComponent(scanId),
    };
}
