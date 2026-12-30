import { createHash } from 'node:crypto';
import type { SecurityScanRecord } from './security-scan.types';

/** One record per team and repository: may its packages go to OSV.dev, and are its alerts on. */
export const monitorKey = ({
    organizationId,
    teamId,
    repository: r,
}: Pick<SecurityScanRecord, 'organizationId' | 'teamId' | 'repository'>) =>
    createHash('sha256')
        .update(
            JSON.stringify([organizationId, teamId, r.platform, r.host, r.id]),
        )
        .digest('hex');
