"use client";

import type { CSSProperties } from "react";
import { severityColorVar } from "@components/system/issue-severity-level-badge";
import type { IssueListItem } from "@services/issues/types";
import { SeverityLevel } from "src/core/types";
import { cn } from "src/core/utils/components";

const ORDER = [
    SeverityLevel.CRITICAL,
    SeverityLevel.HIGH,
    SeverityLevel.MEDIUM,
    SeverityLevel.LOW,
];

const LABEL: Record<SeverityLevel, string> = {
    critical: "Critical",
    high: "High",
    medium: "Medium",
    low: "Low",
};

export const SeveritySummary = ({
    findings,
    selected,
    onSelect,
}: {
    findings: IssueListItem[];
    selected: SeverityLevel | null;
    onSelect: (severity: SeverityLevel | null) => void;
}) => {
    if (!findings.length && !selected) return null;

    return (
        <div className="flex flex-wrap gap-2">
            {ORDER.map((severity) => {
                const count = findings.filter(
                    (f) => f.severity === severity,
                ).length;
                const active = selected === severity;
                if (!count && !active) return null;
                return (
                    <button
                        key={severity}
                        type="button"
                        aria-pressed={active}
                        onClick={() => onSelect(active ? null : severity)}
                        style={
                            {
                                "--tier": severityColorVar[severity],
                            } as CSSProperties
                        }
                        className={cn(
                            "bg-card-lv1 border-card-lv3/60 hover:border-card-lv3 inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-left transition-colors",
                            active && "border-(--tier) hover:border-(--tier)",
                        )}>
                        <span className="text-text-secondary flex items-center gap-2 text-xs">
                            <span
                                className="size-2 rounded-full bg-(--tier)"
                                aria-hidden
                            />
                            {LABEL[severity]}
                        </span>
                        <span
                            className={cn(
                                "text-xs font-medium tabular-nums",
                                count === 0
                                    ? "text-text-tertiary"
                                    : "text-text-primary",
                            )}>
                            {count}
                        </span>
                    </button>
                );
            })}
        </div>
    );
};
