import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { packageCheckRequest } from "./fetch";
import type { Analysis, PackageCheck } from "./types";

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

type Areas = {
    analyses: Analysis[];
    setAnalyses: (next: Analysis[]) => void;
};

/**
 * Dependencies in a form. Checking them sends package names out, so a
 * repository starts without them until someone ticks the row, and that choice
 * is saved with the repository when the form is sent. A tick made for one
 * repository is never carried to another.
 */
export function useDependenciesChoice<T extends Areas>(
    choice: T,
    {
        teamId,
        repositoryId,
        keep = false,
    }: {
        teamId?: string;
        repositoryId?: string;
        /** What is ticked was already decided: a saved schedule, or Cloud alone. */
        keep?: boolean;
    },
) {
    const { saved, isError, save } = usePackageCheck(teamId, repositoryId);
    const [picked, setPicked] = useState<{ of?: string; on: boolean }>();
    const { analyses, setAnalyses } = choice;
    const ticked = analyses.includes("supply");
    // Ticked before any repository was chosen: it is for the first one.
    const mine =
        picked && (!picked.of || picked.of === repositoryId)
            ? picked.on
            : undefined;
    const wanted = mine ?? (keep && !picked ? ticked : !!saved?.check);
    useEffect(() => {
        if (picked && !picked.of && repositoryId)
            setPicked({ of: repositoryId, on: picked.on });
        if (wanted !== ticked)
            setAnalyses(
                wanted
                    ? [...analyses, "supply"]
                    : analyses.filter((a) => a !== "supply"),
            );
    }, [picked, repositoryId, wanted, ticked, analyses, setAnalyses]);
    return {
        choice: {
            ...choice,
            setAnalyses: (next: Analysis[]) => {
                const on = next.includes("supply");
                if (on !== ticked) setPicked({ of: repositoryId, on });
                setAnalyses(next);
            },
        },
        /** The saved choice is on its way: sending now could leave them out. */
        loading:
            !!repositoryId && !saved && !isError && mine === undefined && !keep,
        /** Ticked, and the repository's packages were never sent before. */
        firstTime: ticked && !!saved && !saved.check,
        /** Before the scan: it reads this when it lists the packages. */
        commit: async () => {
            if (ticked && repositoryId && !saved?.check)
                await save({ check: true });
        },
    };
}
