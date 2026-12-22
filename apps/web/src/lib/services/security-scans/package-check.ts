import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { packageCheckRequest } from "./fetch";
import type { PackageCheck } from "./types";

const keyOf = (teamId?: string, repositoryId?: string) => [
    "security-scans",
    "package-check",
    teamId,
    repositoryId,
];

/** The saved choice of a repository, and how to change it. */
export function usePackageCheck(teamId?: string, repositoryId?: string) {
    const queryClient = useQueryClient();
    const query = useQuery({
        queryKey: keyOf(teamId, repositoryId),
        queryFn: () =>
            packageCheckRequest({ teamId, repositoryId, operation: "read" }),
        enabled: !!teamId && !!repositoryId,
    });
    return {
        saved: query.data,
        isError: query.isError,
        save: async (change: Partial<PackageCheck>) => {
            const next = await packageCheckRequest({
                teamId,
                repositoryId,
                operation: "set",
                ...change,
            });
            queryClient.setQueryData(keyOf(teamId, repositoryId), next);
            return next;
        },
    };
}

/**
 * The choice as a form holds it: the saved one until someone changes it here,
 * and written only when the form is sent. A change made for one repository is
 * never carried to another.
 */
export function usePackageCheckChoice(teamId?: string, repositoryId?: string) {
    const { saved, isError, save } = usePackageCheck(teamId, repositoryId);
    const [picked, setPicked] = useState<{ of?: string; on: boolean }>();
    const mine = picked && picked.of === repositoryId ? picked.on : undefined;
    return {
        checked: mine ?? saved?.check ?? false,
        setChecked: (on: boolean) => setPicked({ of: repositoryId, on }),
        ready: !!saved,
        isError,
        /** Leaving it unchecked turns off alerts that are on. */
        stopsAlerts: mine === false && !!saved?.alerts,
        commit: async () => {
            if (mine !== undefined && saved && mine !== saved.check)
                await save({ check: mine });
        },
    };
}
