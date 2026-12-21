import { Badge } from "@components/ui/badge";
import {
    TIER_LABEL,
    type FindingReadiness,
} from "@libs/security-scan/domain/fix-queue";
import { cn } from "src/core/utils/components";

const TONE = {
    proven: "text-danger",
    assumes: "text-warning",
    blocked: "text-text-secondary",
    recheck: "text-warning",
} as const;

const MEANING = {
    proven: "The scan holds evidence for it that it checked itself.",
    assumes: "It holds if the stated assumption is true.",
    blocked: "Evidence is missing: an open question, not a confirmed issue.",
    recheck:
        "It was proven on an older version of the code, which has changed since: check that it is still there before acting on it.",
} as const;

/** How ready a deep scan finding is to act on: proven, holds if, check again, or open question. */
export const FindingTierBadge = ({
    readiness,
    className,
}: {
    readiness: FindingReadiness;
    className?: string;
}) => (
    <Badge
        variant="helper"
        data-tier={readiness.tier}
        title={MEANING[readiness.tier]}
        className={cn("shrink-0", TONE[readiness.tier], className)}>
        {TIER_LABEL[readiness.tier]}
    </Badge>
);
