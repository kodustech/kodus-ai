import { axiosAuthorized } from "src/core/utils/axios";
import { pathToApiUrl } from "src/core/utils/helpers";

import type {
    AdvisoryMonitoring,
    SaveScanSchedulePayload,
    ScanEstimate,
    SecurityScan,
    SecurityScanSchedule,
    StartSecurityScanPayload,
} from "./types";

// A function, not a constant: pathToApiUrl resolves to the same-origin proxy
// only when called in the browser.
export const securityScansPath = () => pathToApiUrl("/security-scans");

export const getSecurityScan = async (id: string): Promise<SecurityScan> => {
    const response = await axiosAuthorized.fetcher<{ data: SecurityScan }>(
        `${securityScansPath()}/${encodeURIComponent(id)}`,
    );
    return response.data;
};

export const startSecurityScan = async (
    payload: StartSecurityScanPayload,
): Promise<SecurityScan> => {
    const response = await axiosAuthorized.post<{ data: SecurityScan }>(
        securityScansPath(),
        payload,
    );

    return response.data;
};

export const cancelSecurityScan = async (
    scanId: string,
): Promise<SecurityScan> => {
    const response = await axiosAuthorized.post<{ data: SecurityScan }>(
        `${securityScansPath()}/${scanId}/cancel`,
        {},
    );

    return response.data;
};

export const securityScanSchedulesPath = () =>
    `${securityScansPath()}/schedules`;

export const saveSecurityScanSchedule = async (
    payload: SaveScanSchedulePayload,
): Promise<SecurityScanSchedule> => {
    const response = await axiosAuthorized.put<{ data: SecurityScanSchedule }>(
        securityScanSchedulesPath(),
        payload,
    );

    return response.data;
};

/** Pauses or resumes a schedule, leaving its settings as they are. */
export const setSecurityScanScheduleEnabled = async (
    teamId: string,
    repositoryId: string,
    enabled: boolean,
): Promise<SecurityScanSchedule> => {
    const response = await axiosAuthorized.patch<{
        data: SecurityScanSchedule;
    }>(`${securityScanSchedulesPath()}/${encodeURIComponent(repositoryId)}`, {
        teamId,
        enabled,
    });

    return response.data;
};

export const removeSecurityScanSchedule = async (
    teamId: string,
    repositoryId: string,
): Promise<void> => {
    await axiosAuthorized.deleted(
        `${securityScanSchedulesPath()}/${encodeURIComponent(repositoryId)}`,
        { params: { teamId } },
    );
};

export async function estimateSecurityScan(
    payload: Pick<
        StartSecurityScanPayload,
        "repositoryId" | "teamId" | "modelId" | "analyses"
    >,
) {
    const response = await axiosAuthorized.post<{ data: ScanEstimate }>(
        securityScansPath() + "/estimate",
        payload,
    );
    return response.data;
}

export async function configureAdvisories(id: string, enabled: boolean) {
    const response = await axiosAuthorized.post<{ data: AdvisoryMonitoring }>(
        `${securityScansPath()}/${encodeURIComponent(id)}/advisories`,
        { enabled },
    );
    return response.data;
}
