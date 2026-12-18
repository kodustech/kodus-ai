import type {
    Analysis,
    ScanEstimate,
    ScanUsage,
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
    customInstructions?: string;
    businessPolicies?: string[];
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
const dollars = (n: number) =>
    n === 0 ? "$0.00" : n < 0.01 ? "<$0.01" : "$" + n.toFixed(2);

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
            JSON.stringify(s.businessPolicies ?? []) ===
                JSON.stringify(scope.businessPolicies ?? []) &&
            (s.customInstructions ?? "") ===
                (scope.customInstructions?.trim() ?? "") &&
            !(s.instructionReview && "skipped" in s.instructionReview) &&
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

function combine(parts: ScanUsage[]): ScanUsage {
    return {
        tokens: parts.reduce((sum, p) => sum + p.tokens, 0),
        usd: parts.every((p) => p.usd !== undefined)
            ? parts.reduce((sum, p) => sum + (p.usd ?? 0), 0)
            : undefined,
    };
}

function range(start: string, end: string) {
    return start === end ? start : start + "–" + end;
}

export function fileEstimate(quote: ScanEstimate, scope: Scope) {
    const code = scope.analyses.includes("code");
    const inventory = scope.analyses.some((a) => a !== "code");
    const cloud = scope.analyses.includes("cloud") && quote.cloudTriage;
    const plan = code ? quote[scope.mode] : undefined;
    if (code && !plan) return;
    const wantsReview =
        scope.customInstructions?.trim() || scope.businessPolicies?.length;
    const extra = scope.businessPolicies?.length
        ? quote.policyReviews?.[scope.businessPolicies.length - 1]
        : wantsReview
          ? quote.instructions
          : undefined;
    if (wantsReview && !extra) return;
    const parts = [
        ...(extra ? [extra] : []),
        ...(plan ? [plan] : []),
        ...(inventory ? [quote.inventory] : []),
        ...(cloud ? [cloud] : []),
    ];
    return {
        ...combine(parts),
        low: combine(parts.map((p) => p.low ?? p)),
        high: combine(parts.map((p) => p.high ?? p)),
        basis: [
            plan &&
                plan.files.toLocaleString("en-US") +
                    (plan.files === 1 ? " file" : " files"),
            inventory && "Inventory review",
            cloud && "Cloud ranking",
            extra &&
                (scope.businessPolicies?.length
                    ? "Policy review"
                    : "Report note"),
            plan?.unknownSizes ? "Some sizes assumed" : undefined,
        ]
            .filter(Boolean)
            .join(" · "),
    };
}

export function ScanCost({
    quote,
    loading,
    history,
    scope,
    cap,
}: {
    quote?: ScanEstimate;
    loading?: boolean;
    history: SecurityScan[];
    scope?: Scope;
    cap?: { unit: "usd" | "tokens"; value: number };
}) {
    const byFile = scope && quote && fileEstimate(quote, scope);
    const prior =
        !byFile && !loading && scope ? estimateCost(history, scope) : undefined;
    const estimate = byFile ?? prior;
    const basis =
        byFile?.basis ??
        (prior?.count === 1
            ? "1 similar scan"
            : "Median of " + prior?.count + " similar scans");
    const low = byFile?.low ?? prior;
    const high = byFile?.high ?? prior;
    const price =
        low?.usd !== undefined && high?.usd !== undefined
            ? range(dollars(low.usd), dollars(high.usd))
            : undefined;
    const usage =
        low && high
            ? range(
                  formatTokenCount(low.tokens),
                  formatTokenCount(high.tokens),
              ) + " tokens"
            : undefined;
    const typical =
        estimate &&
        (estimate.usd !== undefined
            ? dollars(estimate.usd)
            : formatTokenCount(estimate.tokens) + " tokens");
    const spread = price ?? usage;
    const above = cap && (low?.[cap.unit] ?? 0) > cap.value;
    const mayExceed = cap && (high?.[cap.unit] ?? 0) > cap.value;
    return (
        <div
            className="bg-card-lv1 border-t px-6 pt-3 text-xs"
            aria-live="polite"
            aria-atomic="true">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <span className="text-text-primary font-medium">
                    {estimate
                        ? price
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
                        ? typical
                        : loading
                          ? "Estimating…"
                          : "Billed by your provider"}
                </span>
            </div>
            {cap && mayExceed && (
                <div className="text-warning text-right">
                    {(above ? "Above limit of " : "May exceed limit of ") +
                        (cap.unit === "usd"
                            ? dollars(cap.value)
                            : formatTokenCount(cap.value) + " tokens")}
                </div>
            )}
            {estimate ? (
                <details className="text-text-secondary mt-1">
                    <summary className="w-fit cursor-pointer">
                        Estimate details
                    </summary>
                    {spread && spread !== typical && (
                        <div className="flex flex-wrap justify-between gap-x-2">
                            <span>Estimated range</span>
                            <span className="tabular-nums">{spread}</span>
                        </div>
                    )}
                    <div>
                        {[
                            price
                                ? formatTokenCount(estimate.tokens) + " tokens"
                                : "USD price unavailable",
                            basis,
                        ].join(" · ")}
                    </div>
                </details>
            ) : (
                scope &&
                !loading && (
                    <div className="text-text-secondary">
                        Estimate unavailable
                    </div>
                )
            )}
        </div>
    );
}
