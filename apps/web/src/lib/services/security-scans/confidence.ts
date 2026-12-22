import type {
    FindingReadiness,
    QueueItem,
} from "@libs/security-scan/domain/fix-queue";

export type ConfidenceLevel = "high" | "medium" | "low";
export type Confidence = { level: ConfidenceLevel; why: string };

const FINDING: Record<FindingReadiness["tier"], Confidence> = {
    proven: { level: "high", why: "Confirmed by the scan" },
    assumes: { level: "medium", why: "Depends on your setup" },
    recheck: { level: "medium", why: "Code changed since confirmed" },
    blocked: { level: "low", why: "Could not be confirmed" },
};

export const findingConfidence = ({ tier }: Pick<FindingReadiness, "tier">) =>
    FINDING[tier];

/** Matched by the shape of a text: it may be an example, or harmless. */
const BY_PATTERN = /^(secret|agent):/;

/**
 * How sure the scan is that an issue is real, and why. High only for what was
 * confirmed or read as it is; how bad it would be is the severity, not this.
 */
export function confidenceOf(
    item: Pick<QueueItem, "key" | "sure" | "readiness">,
): Confidence {
    if (item.readiness) return findingConfidence(item.readiness);
    if (item.sure === "reported")
        return { level: "medium", why: "Published advisory" };
    if (BY_PATTERN.test(item.key))
        return { level: "medium", why: "Matched by a pattern" };
    return { level: "high", why: "Found by a check" };
}

/** "Medium confidence: depends on your setup", where no column names it. */
export const confidenceText = ({ level, why }: Confidence) =>
    `${level[0].toUpperCase()}${level.slice(1)} confidence: ${why[0].toLowerCase()}${why.slice(1)}`;
