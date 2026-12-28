"use client";

import {
    ComponentProps,
    useCallback,
    useEffect,
    useMemo,
    useState,
} from "react";
import Link from "next/link";
import { SkeletonCard } from "@components/system/page-skeletons";
import { Alert, AlertDescription, AlertTitle } from "@components/ui/alert";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import { Card, CardContent, CardHeader } from "@components/ui/card";
import { Input } from "@components/ui/input";
import { Label } from "@components/ui/label";
import { Switch } from "@components/ui/switch";
import { toast } from "@components/ui/toaster/use-toast";
import * as ToggleGroup from "@radix-ui/react-toggle-group";
import {
    getSpendLimitConfig,
    getSpendLimitStatus,
    updateSpendLimit,
} from "@services/spend-limit/fetch";
import {
    UNATTRIBUTED_CREDENTIAL,
    type ManualPricingOverrides,
    type ModelTokenRates,
    type ResolvedModelPricing,
    type SpendLimitConfigView,
    type SpendLimitScope,
} from "@services/spend-limit/types";
import { formatUsd } from "@services/usage/format";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangleIcon, ArrowUpRightIcon, WalletIcon } from "lucide-react";
import { useUnsavedChangesGuard } from "src/core/hooks/use-unsaved-changes-guard";
import { cn } from "src/core/utils/components";

const TOKENS_PER_MILLION = 1_000_000;

const PRICE_FIELDS = [
    { key: "input", label: "Input" },
    { key: "output", label: "Output" },
    { key: "cacheRead", label: "Cache read" },
    { key: "cacheWrite", label: "Cache write" },
] as const;

type PriceField = (typeof PRICE_FIELDS)[number]["key"];
type ModelPrices = Record<PriceField, string>;

const SCOPE_OPTIONS: { value: SpendLimitScope; label: string }[] = [
    { value: "total", label: "Total" },
    { value: "per-model", label: "Per-model" },
    { value: "per-credential", label: "Per-credential" },
];

/** per-token rate -> "$ / 1M tokens" string for display/editing. */
const toPerMillion = (perToken: number): string => {
    if (!Number.isFinite(perToken) || perToken <= 0) return "";
    return String(Number((perToken * TOKENS_PER_MILLION).toFixed(6)));
};

/** "$ / 1M" string -> per-token rate. Empty is treated as 0; invalid as null. */
const fromPerMillion = (value: string): number | null => {
    const trimmed = value.trim();
    if (trimmed === "") return 0;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return parsed / TOKENS_PER_MILLION;
};

const ratesToFields = (rates: ModelTokenRates): ModelPrices => ({
    input: toPerMillion(rates.input.default),
    output: toPerMillion(rates.output.default),
    cacheRead: toPerMillion(rates.cacheRead.default),
    cacheWrite: toPerMillion(rates.cacheWrite.default),
});

const seedPrices = (model: ResolvedModelPricing): ModelPrices =>
    ratesToFields(model.rates);

/** The catalog rates as editable fields, or null when the catalog can't price it. */
const catalogFieldsOf = (model: ResolvedModelPricing): ModelPrices | null =>
    model.catalogRates ? ratesToFields(model.catalogRates) : null;

const fieldsEqual = (a: ModelPrices, b: ModelPrices): boolean =>
    PRICE_FIELDS.every((f) => a[f.key] === b[f.key]);

/**
 * Numeric equality between two per-model price maps — compares the resolved
 * per-token rate, NOT the raw display string. `toPerMillion` normalizes trailing
 * zeros, so "0.1234" and "0.12340" are the same price; a string compare would
 * mark them different and falsely enable Save.
 */
const priceMapsEqual = (
    a: Record<string, ModelPrices>,
    b: Record<string, ModelPrices>,
): boolean => {
    const modelsUnion = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const model of modelsUnion) {
        const pa = a[model];
        const pb = b[model];
        if (!pa || !pb) return false;
        if (
            PRICE_FIELDS.some(
                (f) => fromPerMillion(pa[f.key]) !== fromPerMillion(pb[f.key]),
            )
        ) {
            return false;
        }
    }
    return true;
};

/** Models whose saved price is the estimate itself: confirmed, not guessed. */
const confirmedIn = (data: SpendLimitConfigView): string[] =>
    data.models
        .filter((m) => {
            const catalog = catalogFieldsOf(m);
            return (
                !m.kodus &&
                m.catalogEstimated &&
                m.source === "manual" &&
                !!catalog &&
                fieldsEqual(seedPrices(m), catalog)
            );
        })
        .map((m) => m.model);

/** A model is priceable once it charges for input or output (cache is optional). */
const isModelPriceable = (prices: ModelPrices): boolean => {
    const input = fromPerMillion(prices.input);
    const output = fromPerMillion(prices.output);
    const cacheRead = fromPerMillion(prices.cacheRead);
    const cacheWrite = fromPerMillion(prices.cacheWrite);
    if ([input, output, cacheRead, cacheWrite].some((v) => v === null)) {
        return false;
    }
    return (input ?? 0) > 0 || (output ?? 0) > 0;
};

export const SpendLimitSection = ({
    teamId,
    onGoToProviders,
}: {
    teamId?: string;
    /** Switch the parent Tabs to the Providers panel — this tab's models live
     *  on a sibling tab, not "above". */
    onGoToProviders?: () => void;
}) => {
    const { data, isLoading, refetch } = useQuery({
        queryKey: ["spend-limit", teamId],
        queryFn: () => getSpendLimitConfig(teamId),
        retry: false,
    });

    // Month-to-date spend + run-rate + per-scope breakdowns. The backend's global
    // interceptor turns the "no limit configured" null into a 404, so we only ask
    // for status once a limit is actually enabled — otherwise the readout has
    // nothing to show anyway, and we avoid a noisy (handled) 404 on every load.
    const { data: status } = useQuery({
        queryKey: ["spend-limit-status", teamId],
        queryFn: () => getSpendLimitStatus(),
        enabled: !!data?.enabled,
        retry: false,
    });

    const [enabled, setEnabled] = useState(false);
    const [monthlyLimit, setMonthlyLimit] = useState("");
    const [scope, setScope] = useState<SpendLimitScope>("total");
    const [prices, setPrices] = useState<Record<string, ModelPrices>>({});
    // Estimated prices the person said are right: kept as their own price,
    // though it reads the same as the estimate.
    const [confirmed, setConfirmed] = useState<string[]>([]);
    const [isSaving, setIsSaving] = useState(false);

    // Seed editable state from the fetched config. External-data sync, so an
    // effect is appropriate; keyed on the payload identity.
    const reset = useCallback(() => {
        if (!data) return;
        setEnabled(data.enabled);
        setMonthlyLimit(
            data.monthlyLimitUsd > 0 ? String(data.monthlyLimitUsd) : "",
        );
        setScope(data.scope ?? "total");
        setPrices(
            Object.fromEntries(
                data.models
                    .filter((m) => !m.kodus)
                    .map((m) => [m.model, seedPrices(m)]),
            ),
        );
        setConfirmed(confirmedIn(data));
    }, [data]);
    useEffect(reset, [reset]);

    const models = data?.models ?? [];

    // Month-to-date spend keyed by model — annotates the per-model breakdown.
    const spendByModel = useMemo(
        () => new Map((status?.byModel ?? []).map((s) => [s.model, s])),
        [status],
    );

    const monthlyCost = (model: ResolvedModelPricing) => {
        const spend = spendByModel.get(model.model);
        if (!spend || scope !== "per-model") return undefined;
        const gateway = spend.kodusSpentUsd ?? 0;
        return model.kodus ? gateway : spend.spentUsd - gateway;
    };

    // A model is unpriceable only when its current values aren't a valid price
    // AND the catalog can't price it either (so it can't fall back).
    const unpriceableModels = useMemo(
        () =>
            models
                .filter((m) =>
                    m.kodus
                        ? !m.priced
                        : !isModelPriceable(prices[m.model] ?? seedPrices(m)) &&
                          !m.catalogRates,
                )
                .map((m) => m.model),
        [models, prices],
    );
    const allPriceable = unpriceableModels.length === 0;

    // Still the guess: not confirmed, not replaced by a price of their own.
    const estimatedModels = models
        .filter(
            (m) =>
                !m.kodus &&
                m.catalogEstimated &&
                !confirmed.includes(m.model) &&
                fieldsEqual(
                    prices[m.model] ?? seedPrices(m),
                    catalogFieldsOf(m) ?? seedPrices(m),
                ),
        )
        .map((m) => m.model);

    // Dirty check: only enable "Save" when the form actually differs from the
    // loaded config — so the button isn't lit when nothing changed. Mirrors the
    // exact seeding done in the effect above.
    const isDirty = useMemo(() => {
        const seededEnabled = data?.enabled ?? false;
        const seededLimit =
            data && data.monthlyLimitUsd > 0
                ? String(data.monthlyLimitUsd)
                : "";
        const seededScope = data?.scope ?? "total";
        const seededPrices = data
            ? Object.fromEntries(
                  data.models
                      .filter((m) => !m.kodus)
                      .map((m) => [m.model, seedPrices(m)]),
              )
            : {};
        return (
            enabled !== seededEnabled ||
            monthlyLimit !== seededLimit ||
            scope !== seededScope ||
            !priceMapsEqual(prices, seededPrices) ||
            [...confirmed].sort().join("\n") !==
                (data ? confirmedIn(data) : []).sort().join("\n")
        );
    }, [data, enabled, monthlyLimit, scope, prices, confirmed]);

    useUnsavedChangesGuard({
        id: `byok-budget-${teamId}`,
        isDirty,
        onBlock: () =>
            toast({
                variant: "warning",
                title: "Unsaved budget changes",
                description:
                    "Save or discard your budget changes before leaving.",
            }),
    });

    const updatePrice = (model: string, field: PriceField, value: string) => {
        setPrices((prev) => ({
            ...prev,
            [model]: { ...prev[model], [field]: value },
        }));
    };

    // Reverting to catalog is just setting the inputs back to the catalog
    // values: buildOverrides then sees current == catalog and sends no
    // override, so the model resolves at live catalog rates.
    const revertToCatalog = (model: ResolvedModelPricing) => {
        const catalog = catalogFieldsOf(model);
        if (!catalog) return;
        setPrices((prev) => ({ ...prev, [model.model]: catalog }));
        setConfirmed((prev) => prev.filter((m) => m !== model.model));
    };

    /**
     * The authoritative set of manual overrides. A model gets one only when
     * its current values are a valid price that differs from the catalog, or
     * an estimate the person confirmed. Other catalog-matching (or invalid) models are omitted so they resolve at live
     * catalog rates. Always returns an object (never undefined) so the backend
     * replaces the stored set rather than keeping the old one.
     */
    const buildOverrides = (): ManualPricingOverrides => {
        const overrides: ManualPricingOverrides = {};
        for (const model of models) {
            if (model.kodus) continue;
            const current = prices[model.model];
            if (!current) continue;

            const catalog = catalogFieldsOf(model);
            if (
                catalog &&
                fieldsEqual(current, catalog) &&
                !confirmed.includes(model.model)
            )
                continue; // live catalog
            if (!isModelPriceable(current)) continue; // fall back to catalog/none

            overrides[model.model] = {
                input: fromPerMillion(current.input) ?? 0,
                output: fromPerMillion(current.output) ?? 0,
                cacheRead: fromPerMillion(current.cacheRead) ?? 0,
                cacheWrite: fromPerMillion(current.cacheWrite) ?? 0,
            };
        }
        return overrides;
    };

    const limitValue = Number(monthlyLimit);
    const limitIsValid = monthlyLimit.trim() !== "" && limitValue > 0;

    const handleSave = async () => {
        if (enabled && !limitIsValid) {
            toast({
                variant: "danger",
                title: "Enter a positive monthly limit to enable alerts.",
            });
            return;
        }
        if (enabled && !allPriceable) {
            toast({
                variant: "danger",
                title: "Add a price for every model before enabling.",
                description: `No price for: ${unpriceableModels.join(", ")}.`,
            });
            return;
        }

        setIsSaving(true);
        try {
            await updateSpendLimit({
                enabled,
                monthlyLimitUsd: limitIsValid ? limitValue : 0,
                modelPricing: buildOverrides(),
                scope,
                teamId,
            });
            toast({ variant: "success", title: "Budget & alerts saved" });
            await refetch();
        } catch (error) {
            const unpriceable = (
                error as {
                    response?: { data?: { unpriceableModels?: string[] } };
                }
            )?.response?.data?.unpriceableModels;
            toast({
                variant: "danger",
                title: "Couldn't save budget & alerts",
                description: unpriceable?.length
                    ? `No price found for: ${unpriceable.join(", ")}.`
                    : undefined,
            });
        } finally {
            setIsSaving(false);
        }
    };

    // Run-rate readout — rendered even at $0 (falls back cleanly when no status
    // exists yet). It's a projection only; nothing here ever blocks a review.
    const projectedMonthly = status?.runRate.projectedMonthlyUsd ?? 0;
    const elapsedPct = Math.round((status?.runRate.elapsedFraction ?? 0) * 100);

    return (
        <section className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
                <span className="text-text-secondary">
                    <WalletIcon size={16} />
                </span>
                <div className="flex flex-col">
                    <h3 className="text-text-primary text-sm font-semibold text-balance">
                        Budget & alerts
                    </h3>
                    <p className="text-text-tertiary max-w-prose text-xs text-pretty">
                        Get alerted as spend on your own provider keys
                        approaches a cap. Alerts only — reviews keep running.
                        Set a hard cap with your provider to actually stop
                        spend. Models routed by Kodus are paid from your credits
                        instead, and pause on their own at zero.
                    </p>
                </div>
            </div>

            {isLoading ? (
                <SpendLimitSkeleton />
            ) : models.length === 0 ? (
                <Card color="lv1" className="border-card-lv2 border-dashed">
                    <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
                        <span className="text-text-tertiary">
                            <WalletIcon size={24} />
                        </span>
                        <p className="text-text-secondary max-w-md text-sm text-pretty">
                            Spend alerts watch models you connect with your own
                            key. Connect one on the Providers tab to set a
                            monthly limit.
                        </p>
                        {onGoToProviders && (
                            <Button
                                variant="primary"
                                size="md"
                                onClick={onGoToProviders}>
                                Go to Providers
                            </Button>
                        )}
                    </CardContent>
                </Card>
            ) : (
                <>
                    {/* ── The one action: turn on alerts + set the monthly limit ── */}
                    <Card>
                        <CardHeader className="flex flex-row items-center justify-between gap-6">
                            <div className="flex flex-col gap-1">
                                <Label
                                    htmlFor="spend-limit-enabled"
                                    className="text-text-primary text-sm font-medium">
                                    Enable spend alerts
                                </Label>
                                <p className="text-text-secondary text-sm text-pretty">
                                    Notify at 50%, 75%, 90% and 100% of the
                                    monthly limit.
                                </p>
                            </div>
                            <Switch
                                id="spend-limit-enabled"
                                checked={enabled}
                                onCheckedChange={setEnabled}
                            />
                        </CardHeader>
                        <CardContent className="flex flex-col gap-4">
                            <div>
                                <Label
                                    htmlFor="spend-limit-amount"
                                    className="text-sm font-medium">
                                    Monthly limit (US$)
                                </Label>
                                <Input
                                    id="spend-limit-amount"
                                    inputMode="decimal"
                                    placeholder="1000"
                                    value={monthlyLimit}
                                    onChange={(ev) =>
                                        setMonthlyLimit(ev.target.value)
                                    }
                                    className={cn(
                                        "mt-1.5 max-w-48 tabular-nums",
                                        enabled &&
                                            !limitIsValid &&
                                            "border-danger",
                                    )}
                                />
                                {enabled && !limitIsValid && (
                                    <p className="text-danger mt-1.5 text-xs">
                                        Enter an amount greater than 0.
                                    </p>
                                )}
                            </div>

                            {/* Readout: spent + projected, with an optional
                                breakdown view (grouping only — never changes
                                what alerts fire on). */}
                            <div className="border-card-lv2 flex flex-col gap-2 border-t pt-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <p className="text-text-secondary text-sm tabular-nums">
                                        Projected this month:{" "}
                                        <span className="text-text-primary font-medium">
                                            {formatUsd(projectedMonthly)}
                                        </span>{" "}
                                        <span className="text-text-tertiary text-xs">
                                            (~{elapsedPct}% elapsed)
                                        </span>
                                    </p>
                                    <div className="flex items-center gap-1.5">
                                        <span className="text-text-tertiary text-xs">
                                            Break down by
                                        </span>
                                        <ToggleGroup.Root
                                            type="single"
                                            value={scope}
                                            onValueChange={(value) => {
                                                if (!value) return;
                                                setScope(
                                                    value as SpendLimitScope,
                                                );
                                            }}
                                            className="bg-card-lv2 flex gap-px overflow-hidden rounded-md p-0.5">
                                            {SCOPE_OPTIONS.map((opt) => (
                                                <ToggleGroup.Item
                                                    key={opt.value}
                                                    value={opt.value}
                                                    className="text-text-secondary hover:text-text-primary data-[state=on]:bg-background data-[state=on]:text-primary rounded px-2 py-1 text-xs font-medium transition-colors">
                                                    {opt.label}
                                                </ToggleGroup.Item>
                                            ))}
                                        </ToggleGroup.Root>
                                    </div>
                                </div>
                                <ScopeBreakdown
                                    scope={scope}
                                    status={status ?? null}
                                />
                            </div>
                        </CardContent>
                    </Card>

                    {!allPriceable && (
                        <Alert variant="warning">
                            <AlertTriangleIcon />
                            <AlertTitle className="text-balance">
                                Some models have no price yet
                            </AlertTitle>
                            <AlertDescription className="text-pretty">
                                We couldn't find a price for{" "}
                                <strong className="text-text-primary">
                                    {unpriceableModels.join(", ")}
                                </strong>
                                . Open “Adjust model prices” below to enter the
                                per-token prices — spend can't be tracked for a
                                model we can't price.
                            </AlertDescription>
                        </Alert>
                    )}

                    {estimatedModels.length > 0 && (
                        <Alert variant="warning">
                            <AlertTriangleIcon />
                            <AlertTitle className="text-balance">
                                Some prices are estimated
                            </AlertTitle>
                            <AlertDescription className="text-pretty">
                                We don’t know exactly what your provider charges
                                for{" "}
                                <strong className="text-text-primary">
                                    {estimatedModels.join(", ")}
                                </strong>
                                , so the spend and the alerts here can be off.
                                Check the price in “Adjust model prices” below.
                            </AlertDescription>
                        </Alert>
                    )}

                    {/* ── Advanced: per-model price calibration (collapsed) ── */}
                    <details
                        className="group border-card-lv2 rounded-lg border"
                        open={!allPriceable}>
                        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3">
                            <span className="text-text-primary text-sm font-medium">
                                Adjust model prices
                            </span>
                            <span className="text-text-tertiary text-xs">
                                {models.length}{" "}
                                {models.length === 1 ? "model" : "models"} ·{" "}
                                {!allPriceable
                                    ? "action needed"
                                    : estimatedModels.length > 0
                                      ? `${estimatedModels.length} estimated`
                                      : "from catalog"}
                            </span>
                        </summary>
                        <div className="flex flex-col gap-2 px-4 pb-4">
                            <p className="text-text-tertiary text-xs text-pretty">
                                Prices we found per model — used only to
                                estimate spend. Check them against your provider
                                and adjust if needed.
                            </p>
                            {models.map((model) => (
                                <ModelPricingCard
                                    key={JSON.stringify([
                                        model.model,
                                        !!model.kodus,
                                    ])}
                                    model={model}
                                    prices={
                                        prices[model.model] ?? seedPrices(model)
                                    }
                                    monthlySpend={monthlyCost(model)}
                                    onChange={(field, value) =>
                                        updatePrice(model.model, field, value)
                                    }
                                    onRevert={() => revertToCatalog(model)}
                                    confirmed={confirmed.includes(model.model)}
                                    onConfirm={() =>
                                        setConfirmed((prev) => [
                                            ...prev,
                                            model.model,
                                        ])
                                    }
                                />
                            ))}
                        </div>
                    </details>

                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <Link
                            href="/token-usage"
                            title="See the full cost breakdown on the Costs page"
                            className="text-primary-light inline-flex items-center gap-1 rounded-sm text-sm hover:underline focus-visible:ring-2">
                            Open Costs
                            <ArrowUpRightIcon size={13} />
                        </Link>
                        {isDirty && (
                            <Button
                                type="button"
                                size="md"
                                variant="helper"
                                disabled={isSaving}
                                onClick={reset}>
                                Discard changes
                            </Button>
                        )}
                        <Button
                            type="button"
                            size="md"
                            variant="primary"
                            loading={isSaving}
                            disabled={
                                isSaving ||
                                // Nothing changed since the last save → keep it off.
                                !isDirty ||
                                // Alerts ON needs a valid limit + every model priced.
                                // (Prices/scope alone still save with alerts OFF.)
                                (enabled && (!limitIsValid || !allPriceable))
                            }
                            onClick={handleSave}>
                            Save budget & alerts
                        </Button>
                    </div>
                </>
            )}
        </section>
    );
};

/**
 * The scope-driven spend readout below the toggle. READOUT ONLY — surfaces the
 * chosen breakdown emphasis; it never changes what alerts fire on.
 * - total: the single month-to-date number.
 * - per-model: handled by the pricing-card annotations (nothing extra here).
 * - per-credential: the byCredential list + the unattributed-spend caveat.
 */
function ScopeBreakdown({
    scope,
    status,
}: {
    scope: SpendLimitScope;
    status: {
        spentUsd: number;
        byModel: { model: string; spentUsd: number }[];
        byCredential: { credentialId: string; spentUsd: number }[];
    } | null;
}) {
    if (scope === "per-model") {
        // The per-model spend readout. The pricing-card annotations also carry
        // it, but they live in a (usually collapsed) accordion, so this is the
        // always-visible breakdown — mirrors the per-credential card below.
        const byModel = status?.byModel ?? [];
        return byModel.length === 0 ? (
            <p className="text-text-tertiary text-sm">
                No model spend recorded this month yet.
            </p>
        ) : (
            <Card color="lv1">
                <CardContent className="flex flex-col gap-1.5 py-3">
                    {byModel.map((m) => (
                        <div
                            key={m.model}
                            className="flex items-center justify-between gap-3 text-sm tabular-nums">
                            <span className="text-text-secondary truncate">
                                {m.model}
                            </span>
                            <span className="text-text-primary font-medium">
                                {formatUsd(m.spentUsd)}
                            </span>
                        </div>
                    ))}
                </CardContent>
            </Card>
        );
    }

    if (scope === "total") {
        return (
            <p className="text-text-secondary text-sm tabular-nums">
                Spent this month:{" "}
                <span className="text-text-primary font-medium">
                    {formatUsd(status?.spentUsd ?? 0)}
                </span>
            </p>
        );
    }

    // per-credential
    const byCredential = status?.byCredential ?? [];
    const unattributed = byCredential.find(
        (c) => c.credentialId === UNATTRIBUTED_CREDENTIAL && c.spentUsd > 0,
    );

    return (
        <div className="flex flex-col gap-2">
            {byCredential.length === 0 ? (
                <p className="text-text-tertiary text-sm">
                    No credential spend recorded this month yet.
                </p>
            ) : (
                <Card color="lv1">
                    <CardContent className="flex flex-col gap-1.5 py-3">
                        {byCredential.map((c) => (
                            <div
                                key={c.credentialId}
                                className="flex items-center justify-between gap-3 text-sm tabular-nums">
                                <span className="text-text-secondary truncate">
                                    {c.credentialId === UNATTRIBUTED_CREDENTIAL
                                        ? "Unattributed"
                                        : c.credentialId}
                                </span>
                                <span className="text-text-primary font-medium">
                                    {formatUsd(c.spentUsd)}
                                </span>
                            </div>
                        ))}
                    </CardContent>
                </Card>
            )}
            {unattributed && (
                <p className="text-text-tertiary text-xs text-pretty">
                    Some spend couldn't be matched to a specific credential (a
                    model was likely removed or renamed) — see Total for the
                    full picture.
                </p>
            )}
        </div>
    );
}

const SOURCE_BADGE: Record<
    ResolvedModelPricing["source"],
    { variant: ComponentProps<typeof Badge>["variant"]; label: string }
> = {
    catalog: { variant: "secondary", label: "Catalog" },
    manual: { variant: "primary-dark", label: "Manual" },
    none: { variant: "error", label: "No price" },
};

const ESTIMATED_BADGE = {
    variant: "helper",
    label: "Estimated",
} as const;

function ModelPricingCard({
    model,
    prices,
    monthlySpend,
    onChange,
    onRevert,
    confirmed,
    onConfirm,
}: {
    model: ResolvedModelPricing;
    prices: ModelPrices;
    monthlySpend?: number;
    onChange: (field: PriceField, value: string) => void;
    onRevert: () => void;
    /** The person said the estimate is their price. */
    confirmed: boolean;
    onConfirm: () => void;
}) {
    if (model.kodus) {
        const fields = seedPrices(model);
        return (
            <Card>
                <CardHeader>{model.model} · Kodus · Read-only</CardHeader>
                <CardContent className="text-text-secondary text-xs">
                    {model.priced ? (
                        <>
                            <p>Primary rate per 1M tokens (USD)</p>
                            <p>
                                {PRICE_FIELDS.map(
                                    ({ key, label }) =>
                                        label + " " + (fields[key] || "0"),
                                ).join(" · ")}
                            </p>
                            <p>
                                Spend uses the rate charged for each call,
                                including fallback.
                            </p>
                        </>
                    ) : (
                        "Kodus rate unavailable"
                    )}
                    {monthlySpend !== undefined && (
                        <p>{formatUsd(monthlySpend)} this month</p>
                    )}
                </CardContent>
            </Card>
        );
    }
    const catalog = catalogFieldsOf(model);
    const matchesCatalog = catalog ? fieldsEqual(prices, catalog) : false;

    // Effective source reflects what will actually be used on save: catalog
    // when the inputs match the catalog, manual when they deviate, none when
    // there's no usable price.
    const source: ResolvedModelPricing["source"] = !isModelPriceable(prices)
        ? "none"
        : matchesCatalog && !confirmed
          ? "catalog"
          : "manual";
    const estimated = source === "catalog" && !!model.catalogEstimated;
    const badge = estimated ? ESTIMATED_BADGE : SOURCE_BADGE[source];

    return (
        <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-3 pb-3">
                <span className="text-text-primary truncate text-sm font-medium">
                    {model.model}
                </span>
                <div className="flex shrink-0 items-center gap-2">
                    {monthlySpend !== undefined && (
                        <span className="text-text-tertiary text-xs tabular-nums">
                            {formatUsd(monthlySpend)} this month
                        </span>
                    )}
                    <Badge variant={badge.variant}>{badge.label}</Badge>
                </div>
            </CardHeader>
            <CardContent>
                <div className="flex flex-col gap-3">
                    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                        {PRICE_FIELDS.map((field) => {
                            const id = `${model.model}-${field.key}`;
                            return (
                                <div
                                    key={field.key}
                                    className="flex flex-col gap-1">
                                    <Label
                                        htmlFor={id}
                                        className="text-text-tertiary text-xs">
                                        {field.label} ($/1M)
                                    </Label>
                                    <Input
                                        id={id}
                                        inputMode="decimal"
                                        placeholder="0"
                                        value={prices[field.key]}
                                        onChange={(ev) =>
                                            onChange(field.key, ev.target.value)
                                        }
                                        className="tabular-nums"
                                    />
                                </div>
                            );
                        })}
                    </div>
                    <p className="text-text-tertiary text-xs text-pretty">
                        Enter $0 for any token type your provider doesn't bill —
                        cache writes are often free. To restore the catalog
                        price for every field, use “Revert to catalog price”.
                    </p>
                    {estimated && (
                        <div className="flex flex-wrap items-center gap-2">
                            <p className="text-warning text-xs text-pretty">
                                We don’t know exactly what your provider charges
                                for this model. Change the values, or confirm
                                them.
                            </p>
                            <Button
                                type="button"
                                size="xs"
                                variant="helper"
                                onClick={onConfirm}>
                                This is my price
                            </Button>
                        </div>
                    )}
                    {catalog && (!matchesCatalog || confirmed) && (
                        <Button
                            type="button"
                            size="xs"
                            variant="cancel"
                            className="self-start"
                            onClick={onRevert}>
                            Revert to catalog price
                        </Button>
                    )}
                </div>
            </CardContent>
        </Card>
    );
}

/** Shaped like what loads: the enable/limit card, then the breakdown card. */
function SpendLimitSkeleton() {
    return (
        <div className="flex flex-col gap-2">
            <SkeletonCard lines={1} />
            <SkeletonCard lines={3} />
        </div>
    );
}
