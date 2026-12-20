import { useQuery, useQueryClient } from "@tanstack/react-query";
import { axiosAuthorized } from "src/core/utils/axios";

import { securityScansPath } from "./fetch";

/** A repository check the team decided not to act on, until a review date. */
export type AcceptedRisk = {
    key: string;
    reason: string;
    by?: string;
    at: string;
    until?: string;
    expired?: boolean;
};

async function request<T>(payload: Record<string, unknown>) {
    const res = await axiosAuthorized.post<{ data: T }>(
        securityScansPath() + "/accepted-risks",
        payload,
    );
    return res.data;
}

/** The repository's accepted checks, and how to accept or undo one. */
export function useAcceptedRisks(teamId?: string, repositoryId?: string) {
    const client = useQueryClient();
    const key = ["accepted-risks", teamId, repositoryId];
    const query = useQuery({
        queryKey: key,
        enabled: !!(teamId && repositoryId),
        retry: false,
        queryFn: () =>
            request<AcceptedRisk[]>({
                teamId,
                repositoryId,
                operation: "list",
            }),
    });
    const decide = async (
        checkKey: string,
        reason?: string,
        until?: string,
    ) => {
        try {
            await request({
                teamId,
                repositoryId,
                operation: reason ? "accept" : "undo",
                config: reason
                    ? { key: checkKey, reason, ...(until ? { until } : {}) }
                    : { key: checkKey },
            });
        } catch {
            return false;
        }
        await client.invalidateQueries({ queryKey: key });
        return true;
    };
    /** One mark per key, one reason and date; stops at the first that fails. */
    const decideMany = async (
        checkKeys: string[],
        reason: string,
        until?: string,
    ) => {
        for (const checkKey of checkKeys) {
            try {
                await request({
                    teamId,
                    repositoryId,
                    operation: "accept",
                    config: {
                        key: checkKey,
                        reason,
                        ...(until ? { until } : {}),
                    },
                });
            } catch {
                await client.invalidateQueries({ queryKey: key });
                return false;
            }
        }
        await client.invalidateQueries({ queryKey: key });
        return true;
    };
    return {
        marks: query.data ?? [],
        decideMany: teamId && repositoryId ? decideMany : undefined,
        decide: teamId && repositoryId ? decide : undefined,
    };
}
