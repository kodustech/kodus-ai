"use client";

import { type ComponentProps, type ReactNode } from "react";
import { Button } from "@components/ui/button";
import { Input } from "@components/ui/input";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@components/ui/popover";
import { ListFilter, SearchIcon, X } from "lucide-react";

export function FilterMenu({
    count,
    modal = false,
    focusContent = false,
    label = "Filters",
    className,
    align = "end",
    children,
}: {
    count: number;
    modal?: boolean;
    focusContent?: boolean;
    label?: string;
    className?: string;
    align?: "start" | "end";
    children: ReactNode;
}) {
    return (
        <Popover modal={modal}>
            <PopoverTrigger asChild>
                <Button
                    type="button"
                    variant="helper"
                    size="md"
                    className="self-start @max-sm/filters:px-3"
                    leftIcon={<ListFilter aria-hidden />}>
                    <span className="@max-sm/filters:sr-only">Filters</span>
                    {count ? " (" + count + ")" : ""}
                </Button>
            </PopoverTrigger>
            <PopoverContent
                aria-label={label}
                onOpenAutoFocus={
                    focusContent
                        ? (event) => {
                              const panel = event.target;
                              if (!(panel instanceof HTMLElement)) return;
                              event.preventDefault();
                              (
                                  panel.querySelector<HTMLElement>(
                                      '[role="combobox"]',
                                  ) ?? panel
                              ).focus();
                          }
                        : undefined
                }
                align={align}
                collisionPadding={12}
                className={
                    className ?? "grid w-80 grid-cols-1 gap-3 overflow-y-auto"
                }
                style={{
                    maxWidth: "calc(100vw - 24px)",
                    maxHeight:
                        "min(32rem, var(--radix-popover-content-available-height))",
                }}>
                {children}
            </PopoverContent>
        </Popover>
    );
}

export type AppliedFilter = { key: string; label: string; clear: () => void };

export function FilterSearch({
    submitLabel,
    ...props
}: Omit<ComponentProps<typeof Input>, "type" | "size" | "leftIcon"> & {
    submitLabel?: string;
}) {
    const icon = <SearchIcon aria-hidden />;
    return (
        <Input
            {...props}
            type="search"
            size="md"
            leftIcon={
                submitLabel ? (
                    <button
                        type="submit"
                        aria-label={submitLabel}
                        className="focus-visible:ring-ring pointer-events-auto cursor-pointer rounded focus-visible:ring-2">
                        {icon}
                    </button>
                ) : (
                    icon
                )
            }
        />
    );
}

export function FilterToolbar({
    search,
    filters,
    menuProps,
    applied = [],
    appliedLabel,
    searchActive = false,
    onClear,
    clearLabel = "Clear filters",
    actions,
}: {
    search?: ReactNode;
    filters?: ReactNode;
    menuProps?: Pick<
        ComponentProps<typeof FilterMenu>,
        "modal" | "focusContent" | "label" | "className"
    >;
    applied?: AppliedFilter[];
    appliedLabel?: string;
    searchActive?: boolean;
    onClear?: () => void;
    clearLabel?: string;
    actions?: ReactNode;
}) {
    return (
        <div
            data-slot="filter-toolbar"
            className="@container/filters grid w-full min-w-0 grid-cols-1 gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
                {search && (
                    <div className="flex min-w-0 flex-[1_1_8rem] flex-wrap items-center gap-2">
                        {search}
                    </div>
                )}
                {filters && (
                    <FilterMenu {...menuProps} count={applied.length}>
                        {filters}
                    </FilterMenu>
                )}
                {actions}
            </div>
            {(applied.length > 0 || (searchActive && onClear)) && (
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <AppliedFilters chips={applied} label={appliedLabel} />
                    {onClear && (
                        <Button
                            type="button"
                            size="sm"
                            variant="cancel"
                            onClick={onClear}>
                            {clearLabel}
                        </Button>
                    )}
                </div>
            )}
        </div>
    );
}

export function AppliedFilters({
    chips,
    label,
}: {
    chips: AppliedFilter[];
    label?: string;
}) {
    if (!chips.length) return null;
    return (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
            {label && (
                <span className="text-text-secondary text-xs">{label}</span>
            )}
            {chips.map(({ key, label, clear }) => (
                <Button
                    key={key}
                    type="button"
                    size="sm"
                    variant="helper"
                    className="max-w-full"
                    title={label}
                    aria-label={`Remove ${label}`}
                    rightIcon={<X aria-hidden />}
                    onClick={clear}>
                    <span className="truncate">{label}</span>
                </Button>
            ))}
        </div>
    );
}

type ChoiceProps<T extends string> = {
    options: readonly (readonly [T, string])[];
    value: T;
    onChange: (value: T) => void;
};

export function ScopedSearch<T extends string>({
    children,
    ...choice
}: ChoiceProps<T> & { children: ReactNode }) {
    return (
        <div className="@min-[42rem]/filters:bg-card-lv2 @min-[42rem]/filters:ring-card-lv3 grid w-full min-w-0 grid-cols-1 items-center gap-2 @min-[42rem]/filters:grid-cols-[minmax(0,1fr)_auto] @min-[42rem]/filters:gap-0 @min-[42rem]/filters:rounded-xl @min-[42rem]/filters:pr-1 @min-[42rem]/filters:ring-1 @min-[42rem]/filters:[&_input:not(:focus)]:ring-0">
            {children}
            <div className="@max-[42rem]/filters:w-[100cqw] @max-[42rem]/filters:[&_button]:flex-1 @max-[42rem]/filters:[&_button]:px-1.5">
                <FilterOptions label="Search by" {...choice} />
            </div>
        </div>
    );
}

export function FilterOptions<T extends string>({
    label,
    options,
    value,
    onChange,
}: ChoiceProps<T> & { label: string }) {
    return (
        <div
            role="group"
            aria-label={label}
            className="bg-card-lv2 flex max-w-full flex-wrap gap-0.5 rounded-lg p-0.5">
            {options.map(([key, text]) => (
                <button
                    type="button"
                    key={key}
                    aria-pressed={key === value}
                    onClick={() => onChange(key)}
                    className="text-text-secondary hover:text-text-primary aria-pressed:bg-card-lv3 aria-pressed:text-text-primary focus-visible:ring-ring min-h-8 cursor-pointer rounded-md px-3 text-xs font-medium transition-colors focus-visible:ring-2">
                    {text}
                </button>
            ))}
        </div>
    );
}
