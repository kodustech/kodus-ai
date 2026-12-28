import { axiosAuthorized } from "src/core/utils/axios";
import { pathToApiUrl } from "src/core/utils/helpers";

import type {
    AdvisoryMonitoring,
    PackageCheck,
    SaveScanSchedulePayload,
    SecurityScan,
    SecurityScanSchedule,
    StartSecurityScanPayload,
} from "./types";

// A function, not a constant: pathToApiUrl resolves to the same-origin proxy
// only when called in the browser.
export const securityScansPath = () => pathToApiUrl("/security-scans");

/** Every repository a scan ever ran on, for the repository picker. */
export const scannedRepositoriesPath = () =>
    `${securityScansPath()}/repositories`;

/** How well Kodus knows the price of the model a scan would run on. */
export const scanModelPricePath = () => `${securityScansPath()}/model-price`;

/** A scan as the report views read it: no data manifest, no unit progress. */
export type SecurityScanReport = Omit<SecurityScan, "dataManifest">;

/**
 * `parts: "report"` reads the report part only: a fraction of the whole
 * document. Cache it under `securityScanReportQuery`, not the whole scan's key.
 */
export async function getSecurityScan(
    id: string,
    options: { parts: "report" },
): Promise<SecurityScanReport>;
// Last: what a mock of it types as.
export async function getSecurityScan(id: string): Promise<SecurityScan>;
export async function getSecurityScan(
    id: string,
    options?: { parts?: "report" },
): Promise<SecurityScan | SecurityScanReport> {
    const response = await axiosAuthorized.fetcher<{ data: SecurityScan }>(
        `${securityScansPath()}/${encodeURIComponent(id)}`,
        options?.parts === "report"
            ? { params: { parts: "report" } }
            : undefined,
    );
    return response.data;
}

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

/**
 * true looks a finished scan's packages up now, once, and lets later scans do
 * it; the alerts stay as they are. false stops both.
 */
export async function configureAdvisories(id: string, enabled: boolean) {
    const response = await axiosAuthorized.post<{ data: AdvisoryMonitoring }>(
        `${securityScansPath()}/${encodeURIComponent(id)}/advisories`,
        { enabled },
    );
    return response.data;
}

/** Reads or sets whether a repository's packages are checked on OSV.dev. */
export async function packageCheckRequest(
    body: {
        teamId?: string;
        repositoryId?: string;
        operation: "read" | "set";
    } & Partial<PackageCheck>,
) {
    const response = await axiosAuthorized.post<{ data: PackageCheck }>(
        `${securityScansPath()}/package-check`,
        body,
    );
    return response.data;
}
