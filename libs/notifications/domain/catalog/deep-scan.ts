import type { DeepScanOwnedPayload, DeepScanPayload } from './events';

const n = (value: unknown) => Math.max(0, Math.floor(Number(value) || 0));
const plural = (count: number, one: string, many: string) =>
    `${count} ${count === 1 ? one : many}`;

/** "@alice 2, bob 1": who owns the new findings, names only. */
function ownersLine(owners: unknown): string {
    if (!Array.isArray(owners) || !owners.length) return '';
    const named = owners
        .filter((o) => o && typeof o.name === 'string' && n(o.count) > 0)
        .slice(0, 5)
        .map(
            (o) =>
                `${String(o.name).slice(0, 80).toWellFormed()} ${n(o.count)}`,
        );
    if (!named.length) return '';
    return ` New findings by owner: ${named.join(', ')}${owners.length > 5 ? ', …' : ''}.`;
}

/**
 * New findings in files one member owns. The email (guidance) carries the
 * counts and the link only; the in-app body adds each finding's line.
 */
function ownedNotice(metadata: Record<string, unknown>) {
    const { scanId, repoName, scheduled, owner, issueId } =
        metadata as DeepScanOwnedPayload;
    const total = n(metadata.total);
    const tiers = (metadata.tiers ?? {}) as DeepScanOwnedPayload['tiers'];
    const how = [
        n(tiers.proven) && `${n(tiers.proven)} proven`,
        n(tiers.assumes) && `${n(tiers.assumes)} holding under one assumption`,
        n(tiers.recheck) &&
            `${n(tiers.recheck)} to check again because the code changed after it was proven`,
        n(tiers.questions) &&
            plural(n(tiers.questions), 'open question', 'open questions'),
    ].filter(Boolean);
    const guidance =
        `${plural(total, 'new finding', 'new findings')} in files you own or last changed (as ${String(
            owner ?? '',
        )
            .slice(0, 80)
            .toWellFormed()})` +
        (how.length ? `: ${how.join(', ')}` : '') +
        '. Open them in Kodus to see what can happen and the next step.';
    const lines = Array.isArray(metadata.lines)
        ? metadata.lines
              .filter((l): l is string => typeof l === 'string')
              .slice(0, 3)
        : [];
    return {
        title: 'New Deep Scan findings in code you own',
        repoName,
        guidance,
        scheduled,
        label: 'Code you own',
        body:
            `${repoName} · ${guidance}` +
            (lines.length ? ' ' + lines.join(' ') : '') +
            (total > lines.length
                ? ` ${plural(total - lines.length, 'more', 'more')} in Kodus.`
                : ''),
        ctaUrl:
            '/deep-scan?view=findings' +
            (issueId ? '&peek=' + encodeURIComponent(issueId) : '') +
            '&scan=' +
            encodeURIComponent(scanId),
    };
}

export function scanNotice(
    state: 'advisories' | 'completed' | 'failed' | 'budget_reached' | 'owned',
    metadata: Record<string, unknown>,
) {
    if (state === 'owned') return ownedNotice(metadata);
    const { scanId, repoName, scheduled, partial } =
        metadata as DeepScanPayload;
    const wentUp = Number((metadata as DeepScanPayload).wentUp) || 0;
    const cloudNew =
        state === 'completed'
            ? Number((metadata as DeepScanPayload).cloudNew) || 0
            : 0;
    if (state === 'advisories') {
        const count = Number(metadata.count);
        // Some may be old advisories that attackers only now started to use.
        const attacked = Number(metadata.attacked) || 0;
        const title =
            attacked > 0
                ? 'Dependency vulnerability used in real attacks'
                : count === 1
                  ? 'New dependency advisory'
                  : 'New dependency advisories';
        const ids = Array.isArray(metadata.ids)
            ? metadata.ids.slice(0, 3).join(', ')
            : '';
        const subject =
            (count === 1 ? '1 ' : count + ' ') +
            (attacked > 0 ? '' : 'new ') +
            (count === 1 ? 'advisory' : 'advisories');
        const guidance = `Kodus found ${subject} that need action now in this repository's dependencies or the runtime it pins: critical, high, malicious, used in real attacks, a missed Node.js security release, or not yet rated${ids ? ' (' + ids + (count > 3 ? ', …' : '') + ')' : ''}. ${attacked > 0 ? attacked + (attacked === 1 ? ' is' : ' are') + ' on CISA’s list of vulnerabilities used in real attacks. ' : ''}The report shows what fixes each one.`;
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
              : cloudNew > 0
                ? 'New serious problem in your cloud'
                : 'Deep Scan completed';
    const guidance =
        state === 'failed'
            ? 'Open the scan to see what stopped it before trying again.'
            : state === 'budget_reached'
              ? 'The scan stopped early. Review the available results and adjust the limit before running again.'
              : (cloudNew > 0
                    ? `${cloudNew === 1 ? 'One serious cloud problem is' : cloudNew + ' serious cloud problems are'} new or worse since the last read of the account. `
                    : '') +
                (wentUp > 0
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
        // Names of owners in the app only; the email keeps the guidance.
        body: `${scheduled ? 'Scheduled scan' : 'Scan'} for ${repoName}. ${guidance}${state === 'failed' ? '' : ownersLine((metadata as DeepScanPayload).owners)}`,
        ctaUrl:
            '/deep-scan?' +
            (cloudNew > 0 ? 'view=cloud&' : '') +
            'scan=' +
            encodeURIComponent(scanId),
    };
}
