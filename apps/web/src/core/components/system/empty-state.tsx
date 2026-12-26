import type { ReactElement } from "react";

import { KodyIllustration, type KodyPose } from "./kody-illustration";

const poses = {
    "first-use": "welcome",
    "no-results": "searching",
    "all-resolved": "celebrating",
    "no-activity": "sleeping",
    "disconnected": "disconnected",
    "no-findings": "shield",
    "first-rule": "writing",
} as const satisfies Record<string, KodyPose>;

export function EmptyState({
    variant,
    title,
    description,
    action,
    compact = false,
}: {
    variant: keyof typeof poses;
    title: string;
    description?: string;
    action?: ReactElement;
    compact?: boolean;
}) {
    return (
        <div
            className={
                compact
                    ? "flex min-w-0 flex-col items-center gap-2 px-4 py-6 text-center"
                    : "border-card-lv3/60 bg-card-lv1 flex min-w-0 flex-col items-center gap-3 rounded-xl border px-6 py-10 text-center sm:py-16"
            }>
            <KodyIllustration
                pose={poses[variant]}
                size={compact ? "sm" : "md"}
            />
            <div
                role="status"
                className="flex max-w-sm flex-col gap-1 text-pretty wrap-anywhere">
                <p className="text-text-primary font-semibold">{title}</p>
                {description && (
                    <p className="text-text-secondary text-sm">{description}</p>
                )}
            </div>
            {action}
        </div>
    );
}
