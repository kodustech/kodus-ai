"use client";

import { useState } from "react";
import {
    Sheet,
    SheetClose,
    SheetContent,
    SheetDescription,
    SheetHeader,
    SheetTitle,
} from "@components/ui/sheet";
import { ChevronDown, X } from "lucide-react";
import { cn } from "src/core/utils/components";

import type { TimelineMarker } from "../../_services/analytics/review/fetch";
import {
    groupMarkersByDay,
    MARKER_STYLES,
    type MarkerGroup,
} from "./timeline-markers";

type KindFilter = "all" | TimelineMarker["kind"];

const formatDayHeading = (day: string) => {
    if (day === "unknown") return "Unknown date";
    const parsed = Date.parse(`${day}T00:00:00.000Z`);
    if (Number.isNaN(parsed)) return day;
    return new Date(parsed).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
    });
};

const formatWeekLabel = (week: string) => {
    const parsed = Date.parse(`${week}T00:00:00.000Z`);
    if (Number.isNaN(parsed)) return week;
    return new Date(parsed).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        timeZone: "UTC",
    });
};

const formatUtcTime = (iso: string) => {
    const parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) return "";
    return new Date(parsed).toISOString().slice(11, 16) + " UTC";
};

const MarkerGroupRow = ({
    group,
    expanded,
    onToggle,
}: {
    group: MarkerGroup;
    expanded: boolean;
    onToggle: () => void;
}) => {
    const accent = MARKER_STYLES[group.kind].stroke;

    if (group.count === 1) {
        const entry = group.markers[0];
        return (
            <div className="bg-card-lv1 border-card-lv3 flex gap-2.5 rounded-lg border px-3 py-2.5">
                <span
                    className="mt-0.5 w-0.5 shrink-0 self-stretch rounded-full"
                    style={{ backgroundColor: accent }}
                />
                <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                        <span className="text-text-primary text-xs leading-snug font-medium">
                            {group.title}
                        </span>
                        <span className="text-text-tertiary shrink-0 font-mono text-[10px]">
                            {group.kind === "method"
                                ? "Measurement"
                                : formatUtcTime(entry.date)}
                        </span>
                    </div>
                    {entry.details.length > 0 && (
                        <ul className="text-text-tertiary mt-1 flex flex-col gap-0.5 text-xs">
                            {entry.details.map((line, idx) => (
                                <li key={idx} className="break-words">
                                    {line}
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            </div>
        );
    }

    return (
        <div className="bg-card-lv1 border-card-lv3 overflow-hidden rounded-lg border">
            <button
                type="button"
                onClick={onToggle}
                aria-expanded={expanded}
                className="hover:bg-card-lv2/60 flex w-full items-center gap-2.5 px-3 py-2.5 text-left transition-colors">
                <span
                    className="h-4 w-0.5 shrink-0 rounded-full"
                    style={{ backgroundColor: accent }}
                />
                <span className="text-text-primary min-w-0 flex-1 truncate text-xs font-medium">
                    {group.title}
                </span>
                <span className="bg-card-lv2 text-text-secondary shrink-0 rounded px-1.5 py-0.5 font-mono text-[11px] font-medium">
                    ×{group.count}
                </span>
                <ChevronDown
                    className={cn(
                        "text-text-tertiary size-3.5 shrink-0 transition-transform duration-150",
                        expanded && "rotate-180",
                    )}
                />
            </button>

            {expanded && (
                <ul className="border-card-lv3 divide-card-lv3/60 divide-y border-t px-3 py-1">
                    {group.markers.map((entry, idx) => (
                        <li key={idx} className="py-1.5 text-xs">
                            {entry.details.length > 0 ? (
                                <div className="flex flex-col gap-0.5">
                                    {entry.details.map((line, dIdx) => (
                                        <span
                                            key={dIdx}
                                            className="text-text-secondary leading-snug break-words">
                                            {line}
                                        </span>
                                    ))}
                                </div>
                            ) : (
                                <span className="text-text-tertiary font-mono text-[11px]">
                                    {formatUtcTime(entry.date)}
                                </span>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
};

export const TimelineMarkersSheet = ({
    open,
    onOpenChange,
    allMarkers,
    selectedWeek,
    selectedWeekMarkers,
    onClearWeek,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    allMarkers: TimelineMarker[];
    selectedWeek: string | null;
    selectedWeekMarkers?: TimelineMarker[];
    onClearWeek: () => void;
}) => {
    const [kindFilter, setKindFilter] = useState<KindFilter>("all");
    const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>(
        {},
    );

    const activeMarkers =
        selectedWeek && selectedWeekMarkers ? selectedWeekMarkers : allMarkers;

    const methodCount = activeMarkers.filter((m) => m.kind === "method").length;
    const configCount = activeMarkers.filter((m) => m.kind === "config").length;
    const hasBothKinds = methodCount > 0 && configCount > 0;
    const effectiveFilter: KindFilter = hasBothKinds ? kindFilter : "all";

    const filtered =
        effectiveFilter === "all"
            ? activeMarkers
            : activeMarkers.filter((m) => m.kind === effectiveFilter);

    const buckets = groupMarkersByDay(filtered);

    const toggleKey = (key: string) => {
        setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
    };

    const handleOpenChange = (next: boolean) => {
        if (!next) {
            setKindFilter("all");
            setExpandedKeys({});
        }
        onOpenChange(next);
    };

    return (
        <Sheet open={open} onOpenChange={handleOpenChange}>
            <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">
                <SheetHeader className="border-card-lv3 gap-3 border-b px-6 py-4">
                    <div className="flex items-start justify-between gap-4">
                        <div className="flex flex-col gap-1">
                            <SheetTitle className="text-text-primary text-base">
                                Timeline changes
                            </SheetTitle>
                            <SheetDescription className="text-text-secondary text-xs">
                                {activeMarkers.length}{" "}
                                {activeMarkers.length === 1
                                    ? "change"
                                    : "changes"}
                                {selectedWeek
                                    ? ` · week of ${formatWeekLabel(selectedWeek)}`
                                    : " in this period"}
                            </SheetDescription>
                        </div>
                        <SheetClose
                            aria-label="Close timeline changes"
                            className="text-text-tertiary hover:bg-card-lv2 hover:text-text-primary rounded-md p-1 transition-colors">
                            <X className="size-4" />
                        </SheetClose>
                    </div>

                    {(selectedWeek || hasBothKinds) && (
                        <div className="flex flex-wrap items-center gap-2">
                            {selectedWeek && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setExpandedKeys({});
                                        onClearWeek();
                                    }}
                                    className="bg-card-lv2 hover:bg-card-lv3 border-card-lv3 text-text-primary inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors">
                                    <span>
                                        Week of {formatWeekLabel(selectedWeek)}
                                    </span>
                                    <X className="size-3 opacity-70" />
                                </button>
                            )}

                            {hasBothKinds && (
                                <div className="bg-card-lv2 flex w-fit gap-0.5 rounded-full p-0.5">
                                    {(
                                        [
                                            {
                                                value: "all",
                                                label: `All (${activeMarkers.length})`,
                                            },
                                            {
                                                value: "method",
                                                label: `Measurement (${methodCount})`,
                                            },
                                            {
                                                value: "config",
                                                label: `Config (${configCount})`,
                                            },
                                        ] as const
                                    ).map((opt) => (
                                        <button
                                            key={opt.value}
                                            type="button"
                                            onClick={() =>
                                                setKindFilter(opt.value)
                                            }
                                            className={cn(
                                                "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                                                effectiveFilter === opt.value
                                                    ? "bg-card-lv3 text-text-primary"
                                                    : "text-text-tertiary hover:text-text-secondary",
                                            )}>
                                            {opt.label}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                </SheetHeader>

                <div className="flex-1 overflow-y-auto px-6 py-4">
                    {buckets.length === 0 ? (
                        <p className="text-text-tertiary py-8 text-center text-xs">
                            No changes match this filter.
                        </p>
                    ) : (
                        <div className="flex flex-col gap-5">
                            {buckets.map((bucket) => (
                                <section
                                    key={bucket.day}
                                    className="flex flex-col gap-2">
                                    <div className="flex items-center justify-between">
                                        <h3 className="text-text-secondary text-xs font-semibold">
                                            {formatDayHeading(bucket.day)}
                                        </h3>
                                        <span className="text-text-tertiary font-mono text-[11px]">
                                            {bucket.totalCount}
                                        </span>
                                    </div>
                                    <div className="flex flex-col gap-1.5">
                                        {bucket.groups.map((group) => {
                                            const key = `${bucket.day}\0${group.kind}\0${group.title}`;
                                            return (
                                                <MarkerGroupRow
                                                    key={key}
                                                    group={group}
                                                    expanded={Boolean(
                                                        expandedKeys[key],
                                                    )}
                                                    onToggle={() =>
                                                        toggleKey(key)
                                                    }
                                                />
                                            );
                                        })}
                                    </div>
                                </section>
                            ))}
                        </div>
                    )}
                </div>
            </SheetContent>
        </Sheet>
    );
};
