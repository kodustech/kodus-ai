"use client";

import { useCallback, useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@components/ui/alert";
import { DataTable } from "@components/ui/data-table";
import type { WebhookCreationFailure } from "@services/codeManagement/webhookCreationFailures";
import type { RepositoryRow } from "@services/integrations/integrationConfig/fetch";
import type { SortingState } from "@tanstack/react-table";
import { SearchIcon, TriangleAlert } from "lucide-react";

import { createColumns } from "./table-columns";

const PAGE_SIZE = 25;
const firstPage = { pageIndex: 0, pageSize: PAGE_SIZE };
const SEARCH_THRESHOLD = 5;

export const GitRepositoriesTable = ({
    platformName,
    repositories,
    webhookFailures,
    webhookFailuresUnavailable,
    reviewsAllRepositories,
}: {
    repositories: RepositoryRow[];
    platformName: string;
    webhookFailures?: Record<string, WebhookCreationFailure>;
    webhookFailuresUnavailable?: boolean;
    /** The sync adds every repository, so removing or adding by hand is off. */
    reviewsAllRepositories?: boolean;
}) => {
    const [query, setQuery] = useState("");

    const { withoutWebhook, permissionErrors } = useMemo(() => {
        const failures = Object.entries(webhookFailures ?? {});
        const names = new Map<string, string>();
        if (failures.length) {
            for (const repo of repositories)
                names.set(String(repo.id), repo.name);
        }
        const withoutWebhook = failures.map(([repositoryId, failure]) => ({
            repositoryId,
            name: names.get(repositoryId) ?? repositoryId,
            reason: failure?.reason,
            kind: failure?.kind,
        }));
        return {
            withoutWebhook,
            permissionErrors: withoutWebhook.filter(
                (entry) => entry.kind === "permission",
            ).length,
        };
    }, [repositories, webhookFailures]);

    const showSearch =
        repositories.length >= SEARCH_THRESHOLD || query.length > 0;
    const trimmedQuery = query.trim().toLowerCase();
    // The server-rendered input can receive keystrokes before hydration.
    const captureInitialQuery = useCallback(
        (input: HTMLInputElement | null) => {
            if (input) setQuery(input.value);
        },
        [],
    );
    const [sorting, setSorting] = useState<SortingState>([]);
    const [pagination, setPagination] = useState(firstPage);
    const columns = useMemo(
        () =>
            createColumns(repositories.length).filter(
                (column) => !reviewsAllRepositories || column.id !== "actions",
            ),
        [repositories.length, reviewsAllRepositories],
    );
    const index = useMemo(
        () =>
            repositories.map((repo) => ({
                repo,
                label: `${repo.organizationName}/${repo.name}`.toLowerCase(),
            })),
        [repositories],
    );
    const ordered = useMemo(() => {
        if (!sorting.length) return index;
        const compare = new Intl.Collator("en", { numeric: true }).compare;
        const direction = sorting[0].desc ? -1 : 1;
        return [...index].sort((a, b) => direction * compare(a.label, b.label));
    }, [index, sorting]);
    const matches = useMemo(
        () =>
            trimmedQuery
                ? ordered.filter((r) => r.label.includes(trimmedQuery))
                : ordered,
        [ordered, trimmedQuery],
    );
    const matchingCount = matches.length;
    const pageIndex = Math.min(
        pagination.pageIndex,
        Math.max(0, Math.ceil(matchingCount / PAGE_SIZE) - 1),
    );
    const rows = useMemo(
        () =>
            matches
                .slice(pageIndex * PAGE_SIZE, (pageIndex + 1) * PAGE_SIZE)
                .map((entry) => entry.repo),
        [matches, pageIndex],
    );
    const hasAlerts = webhookFailuresUnavailable || withoutWebhook.length > 0;

    return (
        <div>
            {hasAlerts && (
                <div className="flex flex-col gap-3 px-5 py-4">
                    {webhookFailuresUnavailable && (
                        <Alert variant="warning">
                            <TriangleAlert />
                            <AlertTitle>
                                Could not load webhook status
                            </AlertTitle>
                            <AlertDescription>
                                The repositories below are up to date, but
                                whether Kody is notified of their pull requests
                                could not be read this time. Reload the page to
                                try again.
                            </AlertDescription>
                        </Alert>
                    )}

                    {withoutWebhook.length > 0 && (
                        <Alert variant="warning">
                            <TriangleAlert />
                            <AlertTitle>
                                {withoutWebhook.length === 1
                                    ? "A repository has no webhook"
                                    : `${withoutWebhook.length} repositories have no webhook`}
                            </AlertTitle>
                            <AlertDescription>
                                <p>
                                    Kody is never notified of pull requests
                                    opened on these repositories, so no review
                                    runs.{" "}
                                    {permissionErrors > 0
                                        ? `The ${platformName} credential lacks the permission to create webhooks on ${permissionErrors === 1 ? "one of them" : `${permissionErrors} of them`}. `
                                        : ""}
                                    {reviewsAllRepositories
                                        ? "Each sync retries them:"
                                        : "The provider refused the webhook when the selection was saved:"}
                                </p>

                                <ul className="mt-2 space-y-1">
                                    {withoutWebhook.map((entry) => (
                                        <li key={entry.repositoryId}>
                                            <span className="text-text-primary font-medium">
                                                {entry.name}
                                            </span>
                                            {entry.reason
                                                ? `: ${entry.reason}`
                                                : ""}
                                        </li>
                                    ))}
                                </ul>
                            </AlertDescription>
                        </Alert>
                    )}
                </div>
            )}

            {showSearch && (
                <div className="border-card-lv2 flex items-center justify-between gap-3 border-t px-5 py-2.5">
                    <div className="bg-card-lv2 ring-card-lv3 focus-within:ring-ring flex w-full max-w-xs items-center gap-2 rounded-xl px-3 py-2 ring-1 transition focus-within:ring-3">
                        <SearchIcon className="text-text-tertiary size-3.5 shrink-0" />
                        <input
                            type="search"
                            ref={captureInitialQuery}
                            defaultValue={query}
                            onChange={(e) => {
                                setQuery(e.target.value);
                                setPagination(firstPage);
                            }}
                            placeholder="Find repository"
                            aria-label="Find repository"
                            className="text-text-primary placeholder:text-text-tertiary w-full bg-transparent text-xs outline-none"
                        />
                    </div>
                    {trimmedQuery && (
                        <span className="text-text-tertiary text-xs whitespace-nowrap tabular-nums">
                            {matchingCount} of {repositories.length}
                        </span>
                    )}
                </div>
            )}

            <div className="[&_tbody_tr:hover]:bg-card-lv2/50 [&_td]:border-card-lv2 [&_th]:bg-card-lv2/40 [&_th]:text-text-tertiary [&_[data-slot=pagination]]:border-card-lv2 [&_[data-slot=pagination]]:border-t [&_[data-slot=pagination]]:px-5 [&_[data-slot=pagination]]:py-3 [&_td]:h-12 [&_th]:h-10 [&_th]:text-xs [&_th]:font-medium [&>div]:gap-0">
                <DataTable
                    columns={columns}
                    data={rows}
                    pageSize={PAGE_SIZE}
                    manualPagination
                    manualSorting
                    rowCount={matchingCount}
                    state={{
                        pagination: { ...pagination, pageIndex },
                        sorting,
                    }}
                    onPaginationChange={(update) =>
                        setPagination(
                            typeof update === "function"
                                ? update({ ...pagination, pageIndex })
                                : update,
                        )
                    }
                    onSortingChange={(next) => {
                        setSorting(next);
                        setPagination(firstPage);
                    }}
                    EmptyComponent={
                        <span className="text-text-secondary text-sm">
                            {trimmedQuery
                                ? "No repositories match your search."
                                : "No repositories selected yet."}
                        </span>
                    }
                />
            </div>
        </div>
    );
};
