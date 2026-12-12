"use client";

import { useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@components/ui/alert";
import { DataTable } from "@components/ui/data-table";
import type { WebhookCreationFailure } from "@services/codeManagement/webhookCreationFailures";
import type { getIntegrationConfig } from "@services/integrations/integrationConfig/fetch";
import { SearchIcon, TriangleAlert } from "lucide-react";
import type { AwaitedReturnType } from "src/core/types";

import { columns } from "./table-columns";

const SEARCH_THRESHOLD = 5;

export const GitRepositoriesTable = ({
    platformName,
    repositories,
    webhookFailures,
    webhookFailuresUnavailable,
    reviewsAllRepositories,
}: {
    repositories: AwaitedReturnType<typeof getIntegrationConfig>;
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

    const showSearch = repositories.length >= SEARCH_THRESHOLD;
    const trimmedQuery = query.trim().toLowerCase();
    const matchingCount = useMemo(() => {
        if (!trimmedQuery) return repositories.length;
        return repositories.filter((repo) =>
            `${repo.organizationName}/${repo.name}`
                .toLowerCase()
                .includes(trimmedQuery),
        ).length;
    }, [repositories, trimmedQuery]);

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
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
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
                    columns={
                        reviewsAllRepositories
                            ? columns.filter(
                                  (column) => column.id !== "actions",
                              )
                            : columns
                    }
                    data={repositories}
                    pageSize={25}
                    state={{ globalFilter: trimmedQuery }}
                    onGlobalFilterChange={setQuery}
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
