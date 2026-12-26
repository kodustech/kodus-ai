import type {
    TeamMark,
    ThreatArea,
} from "@libs/security-scan/domain/threat-model";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { axiosAuthorized } from "src/core/utils/axios";

import { securityScansPath } from "./fetch";

export type { ThreatArea, TeamMark };

async function request<T>(payload: Record<string, unknown>) {
    const res = await axiosAuthorized.post<{ data: T }>(
        securityScansPath() + "/threat-model",
        payload,
    );
    return res.data;
}

/** What Kodus understood about a repository, and how to correct it. */
export function useThreatModel(teamId?: string, repositoryId?: string) {
    const client = useQueryClient();
    const key = ["threat-model", teamId, repositoryId];
    const query = useQuery({
        queryKey: key,
        enabled: !!(teamId && repositoryId),
        retry: false,
        queryFn: () =>
            request<ThreatArea[]>({
                teamId,
                repositoryId,
                operation: "list",
            }),
    });
    /** The team's version of an area, or none to go back; false when it failed. */
    const mark = async (path: string, marks?: TeamMark) => {
        try {
            await request({
                teamId,
                repositoryId,
                operation: marks ? "mark" : "clear",
                config: { path, ...marks },
            });
        } catch {
            return false;
        }
        await client.invalidateQueries({ queryKey: key });
        return true;
    };
    return {
        areas: query.data ?? [],
        loading: query.isLoading,
        failed: query.isError,
        mark: teamId && repositoryId ? mark : undefined,
    };
}
