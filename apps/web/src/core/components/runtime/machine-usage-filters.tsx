"use client";

import type { ReactNode } from "react";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import type { RuntimeUsageQuery } from "@services/runtime/api";

type FilterOption = { value: string; label: string };

const ALL = "__all__";

export const MachineUsageFilters = ({
    query,
    months,
    repositories,
    environments,
    onChange,
    children,
}: {
    query: RuntimeUsageQuery;
    months: FilterOption[];
    repositories: FilterOption[];
    environments: FilterOption[];
    onChange: (query: RuntimeUsageQuery) => void;
    children?: ReactNode;
}) => {
    const filters = [
        {
            key: "month",
            label: "Month",
            options: months,
            onValueChange: (month: string) => onChange({ ...query, month }),
        },
        {
            key: "repositoryId",
            label: "Repository",
            options: [
                { value: ALL, label: "All repositories" },
                ...repositories,
            ],
            onValueChange: (value: string) =>
                onChange({
                    ...query,
                    repositoryId: value === ALL ? undefined : value,
                }),
        },
        {
            key: "environmentId",
            label: "Environment",
            options: [
                { value: ALL, label: "All environments" },
                ...environments,
            ],
            onValueChange: (value: string) =>
                onChange({
                    ...query,
                    environmentId: value === ALL ? undefined : value,
                }),
        },
    ] as const;
    return (
        <div
            role="group"
            aria-label="Machine usage filters"
            className="flex flex-wrap items-center gap-3">
            {filters.map(({ key, label, options, onValueChange }) => (
                <Select
                    key={key}
                    value={query[key] ?? ALL}
                    onValueChange={onValueChange}>
                    <SelectTrigger
                        size="md"
                        className="w-fit max-w-full sm:w-52"
                        aria-label={label}>
                        <SelectValue className="truncate" />
                    </SelectTrigger>
                    <SelectContent>
                        {options.map(({ value, label: optionLabel }) => (
                            <SelectItem key={value} value={value}>
                                {optionLabel}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            ))}
            {children && <div className="sm:ml-auto">{children}</div>}
        </div>
    );
};
