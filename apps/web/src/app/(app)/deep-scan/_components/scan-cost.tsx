import type {
    Analysis,
    SecurityScan,
    SecurityScanMode,
} from "@services/security-scans/types";

import { formatTokenCount } from "../../issues/_components/security-scan/format";

type Scope = {
    teamId: string;
    repositoryId: string;
    mode: SecurityScanMode;
    analyses: Analysis[];
    modelId?: string;
    contextProfile: string;
    linked: boolean;
};

const sorted = (values: string[]) => [...values].sort().join(",");
const tokens = (scan: SecurityScan) =>
    scan.spend.inputTokens + scan.spend.outputTokens;
const median = (numbers: number[]) => {
    numbers.sort((a, b) => a - b);
    const middle = Math.floor(numbers.length / 2);
    return numbers.length % 2
        ? numbers[middle]
        : (numbers[middle - 1] + numbers[middle]) / 2;
};
const dollars = (n: number) => (n < 0.01 ? "<$0.01" : "$" + n.toFixed(2));

// The page supplies authorized scans newest first. Routing may have changed
// between runs, so never combine runs across different resolved model names.
export function estimateCost(history: SecurityScan[], scope: Scope) {
    const matches = history.filter(
        (s) =>
            s.status === "completed" &&
            s.teamId === scope.teamId &&
            s.repository.id === scope.repositoryId &&
            (s.mode ?? "incremental") === scope.mode &&
            s.modelId === scope.modelId &&
            !!s.includeLinkedRepositories === scope.linked &&
            sorted((s.contextProfile ?? "").split(",")) ===
                sorted(scope.contextProfile.split(",")) &&
            sorted(s.analyses ?? ["code"]) === sorted(scope.analyses) &&
            !s.coverage?.unitsFailed &&
            !s.coverage?.unitsSkippedByBudget &&
            !s.applicationReport?.partial &&
            s.spend?.requests > 0 &&
            tokens(s) > 0,
    );
    if (!matches.length) return;
    const recent = matches
        .filter((s) => s.modelName === matches[0].modelName)
        .slice(0, 5);
    return {
        count: recent.length,
        usd: recent.every((s) => s.spend.usd > 0)
            ? median(recent.map((s) => s.spend.usd))
            : undefined,
        tokens: Math.round(median(recent.map(tokens))),
    };
}

export function ScanCost({
    history,
    scope,
    cap,
}: {
    history: SecurityScan[];
    scope?: Scope;
    cap?: { unit: "usd" | "tokens"; value: number };
}) {
    const estimate = scope && estimateCost(history, scope);
    const hasPrice = estimate?.usd !== undefined;
    const above =
        cap &&
        estimate &&
        (cap.unit === "usd" ? (estimate.usd ?? 0) : estimate.tokens) >
            cap.value;
    return (
        <div
            className="bg-card-lv1 border-t px-6 pt-3 text-xs"
            aria-live="polite"
            aria-atomic="true">
            <div className="flex items-center justify-between gap-2">
                <span className="text-text-primary font-medium">
                    {estimate
                        ? hasPrice
                            ? "Estimated AI cost"
                            : "Estimated usage"
                        : "AI usage"}
                </span>
                <span
                    className={
                        estimate
                            ? "text-text-primary text-lg font-semibold tabular-nums"
                            : "text-text-primary font-medium"
                    }>
                    {estimate
                        ? estimate.usd !== undefined
                            ? dollars(estimate.usd)
                            : formatTokenCount(estimate.tokens) + " tokens"
                        : "Billed by your provider"}
                </span>
            </div>
            <div className="text-text-secondary mt-1 flex flex-wrap justify-between gap-x-2 gap-y-1">
                <span>
                    {estimate
                        ? [
                              hasPrice
                                  ? formatTokenCount(estimate.tokens) +
                                    " tokens"
                                  : "USD price unavailable",
                              estimate.count === 1
                                  ? "1 similar scan"
                                  : "Median of " +
                                    estimate.count +
                                    " similar scans",
                          ].join(" · ")
                        : scope
                          ? "No comparable runs yet"
                          : "Input and output tokens"}
                </span>
                <span className={above ? "text-warning" : undefined}>
                    {cap
                        ? (above ? "Above limit of " : "Limit ") +
                          (cap.unit === "usd"
                              ? dollars(cap.value)
                              : formatTokenCount(cap.value) + " tokens")
                        : "No spend limit"}
                </span>
            </div>
        </div>
    );
}
