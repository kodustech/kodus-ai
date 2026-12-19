import type { DeepScanPayload } from './events';

export function scanNotice(
    state: 'advisories' | 'completed' | 'failed' | 'budget_reached',
    metadata: Record<string, unknown>,
) {
    const { scanId, repoName, scheduled, partial } =
        metadata as DeepScanPayload;
    const wentUp = Number((metadata as DeepScanPayload).wentUp) || 0;
    if (state === 'advisories') {
        const count = Number(metadata.count);
        const title =
            count === 1
                ? 'New dependency advisory'
                : 'New dependency advisories';
        const ids = Array.isArray(metadata.ids)
            ? metadata.ids.slice(0, 3).join(', ')
            : '';
        const subject =
            count === 1 ? '1 new advisory' : count + ' new advisories';
        const guidance = `Kodus found ${subject} that need action now in this repository's dependencies or the runtime it pins: critical, high, malicious, a missed Node.js security release, or not yet rated${ids ? ' (' + ids + (count > 3 ? ', …' : '') + ')' : ''}. The report shows what fixes each one.`;
        return {
            title,
            repoName,
            guidance,
            scheduled,
            label: 'Supply Chain monitoring',
            body: repoName + ' · ' + guidance,
            ctaUrl: '/deep-scan?view=supply&scan=' + encodeURIComponent(scanId),
        };
    }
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
              : (wentUp > 0
                    ? `${wentUp === 1 ? 'One count' : wentUp + ' counts'} of things to fix went up since the last scan. `
                    : '') +
                (partial
                    ? 'Some checks were incomplete. Review the coverage gaps in Kodus.'
                    : 'The results are ready to review in Kodus.');
    return {
        title,
        repoName,
        guidance,
        scheduled,
        body: `${scheduled ? 'Scheduled scan' : 'Scan'} for ${repoName}. ${guidance}`,
        ctaUrl: '/deep-scan?scan=' + encodeURIComponent(scanId),
    };
}
