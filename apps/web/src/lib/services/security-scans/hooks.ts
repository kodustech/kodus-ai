import { useFetch } from "src/core/utils/reactQuery";
import { safeArray } from "src/core/utils/safe-array";

import {
    scannedRepositoriesPath,
    securityScanSchedulesPath,
    securityScansPath,
} from "./fetch";
import {
    isSecurityScanActive,
    type SecurityScan,
    type SecurityScanSchedule,
} from "./types";

const SECURITY_SCANS_LIST_LIMIT = 20;
const ACTIVE_SCAN_POLL_MS = 10_000;

export type ScanRepositorySelection = {
    id: string;
    platform?: string;
    host?: string;
};

/**
 * Recent scans, most recent first: of every repository, or of one, whose own
 * history the scans of the others never push out of the list. Polls while any
 * scan is queued or running.
 */
export const useSecurityScans = (repository?: ScanRepositorySelection) => {
    const { data, ...query } = useFetch<SecurityScan[]>(
        securityScansPath(),
        {
            params: {
                limit: SECURITY_SCANS_LIST_LIMIT,
                ...(repository && {
                    repositoryId: repository.id,
                    ...(repository.platform && {
                        platform: repository.platform,
                    }),
                    ...(repository.host && { host: repository.host }),
                }),
            },
        },
        true,
        {
            placeholderData: (prev) => prev,
            refetchInterval: (q) =>
                safeArray(q.state.data).some(isSecurityScanActive)
                    ? ACTIVE_SCAN_POLL_MS
                    : false,
        },
    );

    return { ...query, data: safeArray(data) };
};

/** Every repository a scan ever ran on, however long ago. */
export const useScannedRepositories = () => {
    const { data, ...query } = useFetch<
        {
            id: string;
            platform: string;
            host: string;
            name: string;
            fullName: string;
        }[]
    >(scannedRepositoriesPath(), undefined, true);

    return { ...query, data: safeArray(data) };
};

/** The repositories' deep scan schedules the caller can see. */
export const useSecurityScanSchedules = () => {
    const { data, ...query } = useFetch<SecurityScanSchedule[]>(
        securityScanSchedulesPath(),
        undefined,
        true,
        { placeholderData: (prev) => prev },
    );

    return { ...query, data: safeArray(data) };
};
