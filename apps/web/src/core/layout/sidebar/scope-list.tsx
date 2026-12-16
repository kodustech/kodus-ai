"use client";

import { useCallback, useId, useMemo, useRef, useState } from "react";
import { buttonVariants } from "@components/ui/button";
import {
    directoryScopeLabel,
    type CodeReviewScope,
} from "@services/parameters/use-code-review-scopes";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { defaultFilter } from "cmdk";
import {
    CheckIcon,
    FolderIcon,
    FolderTreeIcon,
    GlobeIcon,
    Search,
} from "lucide-react";
import { cn } from "src/core/utils/components";
import { middleEllipsis } from "src/core/utils/middle-ellipsis";

import type { ScopeTarget } from "./scope-tools";

type Option = {
    target: ScopeTarget;
    value: string;
    keywords: string[];
    label: string;
    sublabel?: string;
    duplicateIndex?: number;
};

function optionsFor(repositories: CodeReviewScope[]) {
    const options: Option[] = [
        {
            target: { repositoryId: "global" },
            value: "global",
            keywords: [],
            label: "Global",
            sublabel: "applies to every repository",
        },
    ];
    for (const repo of repositories) {
        options.push({
            target: { repositoryId: repo.id },
            value: "repo-" + repo.id,
            keywords: [repo.name],
            label: repo.name,
            sublabel: repo.isSelected ? undefined : "Inherits Global",
        });
        for (const dir of repo.directories) {
            options.push({
                target: { repositoryId: repo.id, directoryId: dir.id },
                value: "dir-" + dir.id,
                keywords: [repo.name, ...(dir.paths ?? [])],
                label: repo.name,
                sublabel: directoryScopeLabel(dir),
            });
        }
    }
    // Keep colliding abbreviations distinguishable, even in filtered results.
    const seen = new Map<string, { first: Option; count: number }>();
    for (const option of options) {
        const key = JSON.stringify([
            middleEllipsis(option.label, option.sublabel ? 24 : 40),
            option.sublabel,
        ]);
        const previous = seen.get(key);
        if (previous) {
            previous.first.duplicateIndex = 1;
            option.duplicateIndex = ++previous.count;
        } else seen.set(key, { first: option, count: 1 });
    }
    return options;
}

// Rank the same IDs and aliases as cmdk before mounting rows. A repository
// and each of its directories are independently searchable and selectable.
function search(options: Option[], query: string) {
    if (!query) return options;
    const matches = options
        .map((option) => ({
            option,
            score: defaultFilter(option.value, query, option.keywords),
        }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score);
    const global = matches.findIndex(
        (match) => match.option.value === "global",
    );
    if (global > 0) matches.push(...matches.splice(global, 1));
    return matches.map((match) => match.option);
}

const group = (option: Option) =>
    option.value === "global" ? "Scope" : "Repositories";

export function ScopeList({
    repositories,
    isLoading,
    isError,
    isCurrent,
    onSelect,
    countFor,
}: {
    repositories: CodeReviewScope[];
    isLoading: boolean;
    isError: boolean;
    isCurrent: (target: ScopeTarget) => boolean;
    onSelect: (target: ScopeTarget) => void;
    countFor: (target: ScopeTarget) => React.ReactNode;
}) {
    const list = useRef<HTMLDivElement>(null);
    const id = useId();
    const [query, setQuery] = useState("");
    const [cursor, setCursor] = useState(0);
    const options = useMemo(() => optionsFor(repositories), [repositories]);
    const matches = useMemo(() => search(options, query), [options, query]);
    const active = Math.min(cursor, matches.length - 1);
    const heading = (index: number) =>
        index === 0 || group(matches[index - 1]) !== group(matches[index]);
    const getItemKey = useCallback(
        (index: number) =>
            JSON.stringify([
                matches[index].target.repositoryId,
                matches[index].target.directoryId,
            ]),
        [matches],
    );
    const virtual = useVirtualizer({
        count: matches.length,
        getScrollElement: () => list.current,
        estimateSize: (index) => (heading(index) ? 68 : 36),
        getItemKey,
        overscan: 5,
        // Keep the aria-activedescendant mounted during pointer scrolling.
        rangeExtractor: (range) => {
            const indices = defaultRangeExtractor(range);
            return active >= 0 && !indices.includes(active)
                ? [...indices, active].sort((a, b) => a - b)
                : indices;
        },
    });
    const move = (index: number) => {
        if (!matches.length) return;
        const next = Math.min(matches.length - 1, Math.max(0, index));
        setCursor(next);
        virtual.scrollToIndex(next, { align: "auto" });
    };
    return (
        <>
            <div className="relative flex justify-center border-b pl-12">
                <Search className="text-text-tertiary absolute top-3.5 left-4 size-5" />
                <input
                    role="combobox"
                    aria-label="Search repositories and directories"
                    aria-autocomplete="list"
                    aria-expanded
                    aria-controls={id}
                    aria-activedescendant={
                        active >= 0 ? id + "-" + active : undefined
                    }
                    className="placeholder:text-text-secondary h-12 w-full rounded-xl bg-transparent py-3 pr-3 text-sm outline-hidden"
                    placeholder="Search repositories and directories…"
                    value={query}
                    onChange={(e) => {
                        setQuery(e.target.value);
                        setCursor(0);
                        if (list.current) list.current.scrollTop = 0;
                    }}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        const key = event.key;
                        const down =
                            key === "ArrowDown" ||
                            (event.ctrlKey && ["n", "j"].includes(key));
                        const up =
                            key === "ArrowUp" ||
                            (event.ctrlKey && ["p", "k"].includes(key));
                        if (key === "Enter") {
                            if (active >= 0) onSelect(matches[active].target);
                        } else if (key === "Home" || (event.metaKey && up))
                            move(0);
                        else if (key === "End" || (down && event.metaKey))
                            move(matches.length - 1);
                        else if (down || up) {
                            let next = active + (down ? 1 : -1);
                            if (event.altKey && active >= 0) {
                                while (
                                    matches[next] &&
                                    group(matches[next]) ===
                                        group(matches[active])
                                )
                                    next += down ? 1 : -1;
                                if (!matches[next])
                                    next = active + (down ? 1 : -1);
                            }
                            move(next);
                        } else return;
                        event.preventDefault();
                    }}
                />
            </div>
            {isLoading || isError || !matches.length ? (
                <div role="status" className="text-text-secondary p-3 text-xs">
                    {isLoading
                        ? "Loading repositories…"
                        : isError
                          ? "Could not load repositories. Reopen to retry."
                          : "No repository matches."}
                </div>
            ) : null}
            <div
                id={id}
                ref={list}
                role="listbox"
                aria-label="Settings scopes"
                className="max-h-[300px] overflow-y-auto">
                <div
                    className="relative"
                    style={{ height: virtual.getTotalSize() }}>
                    {virtual.getVirtualItems().map(({ index, start, key }) => {
                        const { target, label, sublabel, duplicateIndex } =
                            matches[index];
                        const Icon = target.directoryId
                            ? FolderTreeIcon
                            : target.repositoryId === "global"
                              ? GlobeIcon
                              : FolderIcon;
                        return (
                            <div
                                key={key}
                                className="absolute inset-x-1 top-0"
                                style={{ transform: `translateY(${start}px)` }}>
                                {heading(index) && (
                                    <div className="text-primary-light h-8 px-5 py-1.5 text-xs font-medium">
                                        {group(matches[index])}
                                    </div>
                                )}
                                <div
                                    id={id + "-" + index}
                                    role="option"
                                    title={
                                        sublabel
                                            ? label + " · " + sublabel
                                            : label
                                    }
                                    aria-selected={active === index}
                                    aria-current={isCurrent(target)}
                                    aria-posinset={index + 1}
                                    aria-setsize={matches.length}
                                    onMouseMove={() => setCursor(index)}
                                    onClick={() => onSelect(target)}
                                    className={cn(
                                        buttonVariants({
                                            size: "md",
                                            variant: "helper",
                                        }),
                                        "aria-selected:bg-card-lv3 flex h-9 w-full items-center justify-between gap-2 py-1.5 text-[13px]",
                                        target.directoryId && "pl-8",
                                    )}>
                                    <Icon
                                        className="text-text-tertiary size-4 shrink-0"
                                        aria-hidden
                                    />
                                    <span className="flex min-w-0 flex-1 items-baseline gap-2">
                                        <span
                                            title={label}
                                            className={cn(
                                                "truncate",
                                                sublabel && "max-w-[70%]",
                                            )}>
                                            {middleEllipsis(
                                                label,
                                                sublabel ? 24 : 40,
                                            )}
                                        </span>
                                        {sublabel && (
                                            <span className="text-text-tertiary min-w-0 truncate font-mono text-[11px]">
                                                {sublabel}
                                            </span>
                                        )}
                                    </span>
                                    {duplicateIndex && (
                                        <span
                                            className="text-text-secondary shrink-0 font-mono text-xs"
                                            title={
                                                target.directoryId ??
                                                target.repositoryId
                                            }>
                                            #{duplicateIndex}
                                        </span>
                                    )}
                                    {countFor(target)}
                                    {isCurrent(target) && (
                                        <CheckIcon
                                            className="text-primary-light size-4 shrink-0"
                                            aria-hidden
                                        />
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
        </>
    );
}
