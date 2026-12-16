"use client";

import { useState } from "react";
import { DataTable } from "@components/ui/data-table";
import { ErrorCard } from "@components/ui/error-card";
import { Input } from "@components/ui/input";
import { Page } from "@components/ui/page";
import { useDebouncedCallback } from "@hooks/use-debounced-callback";
import { USER_LOGS_PATHS } from "@services/userLogs";
import { getUserLogs } from "@services/userLogs/fetch";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { endOfDay, parseISO, startOfDay } from "date-fns";
import { SearchIcon } from "lucide-react";
import { generateQueryKey } from "src/core/utils/reactQuery";

import { columns } from "./columns";
import { DateRangeFilter } from "./date-range-filter";

const PAGE_SIZE = 100;
const firstPage = { pageIndex: 0, pageSize: PAGE_SIZE };

export const UserLogsPageClient = () => {
    const [query, setQuery] = useState("");
    const [search, setSearch] = useState("");
    const [dateRange, setDateRange] = useState<{
        from: string;
        to: string;
    } | null>(null);
    const [pagination, setPagination] = useState(firstPage);

    const applySearch = useDebouncedCallback((value: string) => {
        setSearch(value);
        setPagination(firstPage);
    }, 400);

    const params = {
        page: pagination.pageIndex + 1,
        limit: PAGE_SIZE,
        ...(search && { search }),
        ...(dateRange && {
            startDate: startOfDay(parseISO(dateRange.from)).toISOString(),
            endDate: endOfDay(parseISO(dateRange.to)).toISOString(),
        }),
    };

    const { data, isPending, isPlaceholderData, isError, refetch } = useQuery({
        queryKey: generateQueryKey(USER_LOGS_PATHS.GET_LOGS, { params }),
        queryFn: () => getUserLogs(params),
        // Keeps the page count on screen while the next page loads.
        placeholderData: keepPreviousData,
        staleTime: 0,
    });

    const handleDateRangeChange = (range: { from: string; to: string }) => {
        setDateRange(range);
        setPagination(firstPage);
    };

    return (
        <Page.Root className="overflow-hidden pb-0">
            <Page.Header>
                <Page.TitleContainer>
                    <Page.Title>User Activity Logs</Page.Title>
                    <Page.Description>
                        Monitor all user activities and configuration changes
                        across your organization.
                    </Page.Description>
                </Page.TitleContainer>

                <Page.HeaderActions>
                    <DateRangeFilter
                        onDateRangeChange={handleDateRangeChange}
                        initialRange={dateRange || undefined}
                    />

                    <Input
                        size="md"
                        value={query}
                        className="w-64"
                        leftIcon={<SearchIcon />}
                        placeholder="Search logs..."
                        onChange={(e) => {
                            setQuery(e.target.value);
                            applySearch(e.target.value);
                        }}
                    />
                </Page.HeaderActions>
            </Page.Header>

            <Page.Content className="overflow-auto px-0 [&_[data-slot=pagination]]:px-5 [&_[data-slot=pagination]]:pb-3">
                {isError ? (
                    <ErrorCard
                        message="Could not load the activity logs."
                        onRetry={() => refetch()}
                    />
                ) : (
                    <DataTable
                        columns={columns}
                        data={data?.logs ?? []}
                        loading={isPending || isPlaceholderData}
                        pageSize={PAGE_SIZE}
                        manualPagination
                        rowCount={data?.total ?? 0}
                        state={{ pagination }}
                        onPaginationChange={setPagination}
                    />
                )}
            </Page.Content>
        </Page.Root>
    );
};
