import { computeScanFingerprint } from '@libs/issues/domain/scan-fingerprint';

import { ScanFinding, SecurityScanRecord } from './security-scan.types';

/**
 * The issue a scan finding is stored as: the issue it is one more place of
 * (`occurrenceOf`), the one it was folded into when the engine matched it to
 * a stored finding (`storedAs`), else its own identity.
 * Shared with the security-scan eval, so it scores what the job stores.
 */
export function fingerprintOf(
    scan: {
        repository: Pick<
            SecurityScanRecord['repository'],
            'platform' | 'host' | 'id'
        >;
    },
    finding: ScanFinding,
): string {
    if (finding.occurrenceOf) {
        return finding.occurrenceOf;
    }
    if (finding.storedAs) {
        return finding.storedAs;
    }
    return ownFingerprintOf(scan, finding);
}

/**
 * The finding's own identity, whatever issue it is stored under: what a later
 * scan computes when it finds the same place again.
 */
export function ownFingerprintOf(
    scan: {
        repository: Pick<
            SecurityScanRecord['repository'],
            'platform' | 'host' | 'id'
        >;
    },
    finding: ScanFinding,
): string {
    return computeScanFingerprint({
        repositoryPlatform: scan.repository.platform,
        repositoryHost: scan.repository.host ?? '',
        repositoryId: scan.repository.id,
        vulnerabilityClass: finding.vulnerabilityClass,
        filePath: finding.filePath,
        symbol: finding.symbol,
        cwe: finding.cwe,
        appWide: finding.appWide,
    });
}

const SEVERITY_ORDER = ['low', 'medium', 'high', 'critical'] as const;
type Severity = (typeof SEVERITY_ORDER)[number];

/**
 * One severity per fingerprint. Two places of one issue are stored as two
 * reported rows under the host issue's fingerprint, each with the severity
 * its own finding got; the issue itself already takes the worst of them
 * (issues.interface.ts), so every row of a fingerprint takes the worst
 * severity of that fingerprint, among `rows` and the rows already `known`.
 * A row that is raised keeps its own rating as `ownSeverity`, so the place's
 * rating is not lost. Rows without a fingerprint are left alone.
 */
export function calibrateSeverity<
    T extends {
        fingerprint?: string;
        severity: Severity;
        ownSeverity?: Severity;
    },
>(rows: T[], known: readonly T[] = []): T[] {
    const worst = new Map<string, Severity>();
    for (const row of [...known, ...rows]) {
        if (!row.fingerprint) continue;
        const was = worst.get(row.fingerprint);
        if (
            !was ||
            SEVERITY_ORDER.indexOf(row.severity) > SEVERITY_ORDER.indexOf(was)
        )
            worst.set(row.fingerprint, row.severity);
    }
    return rows.map((row) => {
        const top = row.fingerprint ? worst.get(row.fingerprint) : undefined;
        if (
            !top ||
            SEVERITY_ORDER.indexOf(top) <= SEVERITY_ORDER.indexOf(row.severity)
        )
            return row;
        return {
            ...row,
            severity: top,
            ownSeverity: row.ownSeverity ?? row.severity,
        };
    });
}
