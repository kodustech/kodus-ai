import { useQuery, useQueryClient } from "@tanstack/react-query";
import { axiosAuthorized } from "src/core/utils/axios";

import type { DecisionEntry } from "./decisions";
import { securityScansPath } from "./fetch";

/** A repository check the team decided not to act on, until a review date. */
export type AcceptedRisk = {
    key: string;
    reason: string;
    by?: string;
    at: string;
    until?: string;
    expired?: boolean;
    /** How many entries its history has. */
    history?: number;
};

async function request<T>(payload: Record<string, unknown>) {
    const res = await axiosAuthorized.post<{ data: T }>(
        securityScansPath() + "/accepted-risks",
        payload,
    );
    return res.data;
}

/** One cache entry per repository, whoever reads its accepted checks. */
export const acceptedRisksQuery = (teamId?: string, repositoryId?: string) => ({
    queryKey: ["accepted-risks", teamId, repositoryId],
    enabled: !!(teamId && repositoryId),
    retry: false,
    queryFn: () =>
        request<AcceptedRisk[]>({ teamId, repositoryId, operation: "list" }),
});

/** The repository's accepted checks, and how to accept or undo one. */
export function useAcceptedRisks(teamId?: string, repositoryId?: string) {
    const client = useQueryClient();
    const { queryKey: key } = acceptedRisksQuery(teamId, repositoryId);
    const query = useQuery(acceptedRisksQuery(teamId, repositoryId));
    const decide = async (checkKey: string, reason: string, until?: string) => {
        try {
            await request({
                teamId,
                repositoryId,
                operation: "accept",
                config: { key: checkKey, reason, ...(until ? { until } : {}) },
            });
        } catch {
            return false;
        }
        await client.invalidateQueries({ queryKey: key });
        return true;
    };
    /** Takes an accepted check back: a revoked entry, with why. */
    const revoke = async (checkKey: string, reason: string) => {
        try {
            await request({
                teamId,
                repositoryId,
                operation: "undo",
                config: { key: checkKey, reason },
            });
        } catch {
            return false;
        }
        await client.invalidateQueries({ queryKey: key });
        return true;
    };
    /** What happened to one check, newest first. */
    const history = (checkKey: string) =>
        request<DecisionEntry[]>({
            teamId,
            repositoryId,
            operation: "history",
            config: { key: checkKey },
        });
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
        revoke: teamId && repositoryId ? revoke : undefined,
        history: teamId && repositoryId ? history : undefined,
        historyKey: ["accepted-risks", "history", teamId, repositoryId],
    };
}
