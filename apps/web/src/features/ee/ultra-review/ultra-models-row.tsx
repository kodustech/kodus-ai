"use client";

import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import { Link } from "@components/ui/link";
import { TruncateStart } from "@components/ui/truncate-start";
import { ChevronRightIcon, ChevronsUpDownIcon } from "lucide-react";
import { ProviderAvatar } from "src/features/ee/byok/_components/provider-avatar";
import {
    ModelCombobox,
    type PoolModel,
} from "src/features/ee/byok/_components/routing/task-override-grid";
import { HEAVY_MODE_PLAN_TAG } from "src/features/ee/heavy-mode/plan";

import { ULTRA_MODEL_COUNT } from "./plan";

/**
 * The Ultra models of the organization: three different models, each running
 * a full heavy review, merged into one. Locked on a plan without Ultra, and
 * disabled with fewer than three models of the team's own. A trio not yet
 * complete blocks the save through the card's validation alert.
 */
export function UltraModelsRow({
    pool,
    ultraModelIds,
    fallbackModelId,
    planAllowed,
    editable,
    onSelect,
}: {
    pool: PoolModel[];
    ultraModelIds?: string[];
    fallbackModelId?: string;
    planAllowed: boolean;
    editable: boolean;
    onSelect: (index: number, id?: string) => void;
}) {
    const usable = pool.filter((model) => !model.disabled);
    const enough = usable.length >= ULTRA_MODEL_COUNT;
    const slots = Array.from(
        { length: ULTRA_MODEL_COUNT },
        (_, i) => ultraModelIds?.[i] || undefined,
    );
    const fallback = pool.find((model) => model.id === fallbackModelId);
    const fallbackInTrio = !!fallbackModelId && slots.includes(fallbackModelId);

    const selected = slots.filter(Boolean).length;
    const unavailable = slots.some(
        (id) => id && !usable.some((model) => model.id === id),
    );

    return (
        <details
            data-routing-anchor="ultra"
            className="group border-card-lv3/45 border-t">
            <summary className="hover:bg-card-lv2/30 focus-visible:bg-card-lv2/50 focus-visible:ring-primary-light/40 flex cursor-pointer list-none flex-wrap items-center justify-between gap-3 px-5 py-3.5 text-sm outline-none transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-inset sm:px-6 [&::-webkit-details-marker]:hidden">
                <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                    <ChevronRightIcon
                        aria-hidden
                        className="text-text-tertiary size-4 shrink-0 transition-transform group-open:rotate-90"
                    />
                    <span className="text-text-primary font-medium">
                        Ultra models
                    </span>
                    <span className="text-text-tertiary text-xs">
                        Three-model consensus review
                    </span>
                    {!planAllowed && (
                        <Badge variant="helper">{HEAVY_MODE_PLAN_TAG}</Badge>
                    )}
                </span>
                {planAllowed && (
                    <span className="flex items-center gap-2.5 text-xs">
                        {(unavailable || fallbackInTrio) && (
                            <span className="text-warning font-medium">
                                {unavailable
                                    ? "Model unavailable"
                                    : "Fallback also selected"}
                            </span>
                        )}
                        <span className="text-text-tertiary">
                            {selected} of {ULTRA_MODEL_COUNT} selected
                        </span>
                    </span>
                )}
            </summary>
            <div className="bg-background/35 border-card-lv3/35 border-t px-5 py-4 sm:px-6">
                {!planAllowed ? (
                    <div className="border-card-lv3/60 bg-card-lv2/50 flex max-w-xl flex-col gap-1.5 rounded-xl border border-dashed p-4">
                        <p className="text-text-primary text-sm font-medium">
                            Ultra runs a full Heavy review on three of your
                            models and merges them into one.
                        </p>
                        <p className="text-text-secondary text-xs leading-5">
                            Different models catch different bugs: on our
                            benchmark, three-model trios find more bugs than any
                            single model.
                        </p>
                        <Link
                            href="/settings/subscription"
                            className="mt-1 text-xs">
                            See plans ↗
                        </Link>
                    </div>
                ) : (
                    <>
                        <p className="text-text-secondary mb-3 text-xs">
                            Runs three Heavy reviews and merges the results.
                        </p>
                        <div className="grid max-w-4xl gap-3 md:grid-cols-3">
                            {slots.map((id, index) => {
                                const model = pool.find((m) => m.id === id);
                                const label = `Model ${index + 1}`;
                                const options = pool.map((m) =>
                                    m.id !== id && slots.includes(m.id)
                                        ? {
                                              ...m,
                                              disabled: true,
                                              disabledReason:
                                                  "Already selected.",
                                          }
                                        : m,
                                );
                                const disabled = !editable || (!enough && !id);
                                return (
                                    <div
                                        key={label}
                                        className="flex min-w-0 flex-col gap-1.5">
                                        <span className="text-text-tertiary text-xs font-medium">
                                            {label}
                                        </span>
                                        <ModelCombobox
                                            models={options}
                                            value={id}
                                            gateTask="codeReviewHeavy"
                                            disabled={disabled}
                                            onSelect={(next) =>
                                                onSelect(index, next)
                                            }
                                            defaultOption={{
                                                label: "None",
                                                selected: !id,
                                                onSelect: () => onSelect(index),
                                            }}
                                            trigger={
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant="helper"
                                                    role="combobox"
                                                    aria-label={`Ultra ${label}`}
                                                    disabled={disabled}
                                                    className={
                                                        id
                                                            ? "bg-card-lv2 border-card-lv3/70 text-text-primary min-h-9 w-full justify-between rounded-lg border px-2.5 py-1.5 text-[13px] font-medium"
                                                            : "bg-card-lv2/35 border-card-lv3/45 text-text-secondary hover:bg-card-lv2/70 min-h-9 w-full justify-between rounded-lg border px-2.5 py-1.5 text-[13px] font-normal"
                                                    }
                                                    rightIcon={
                                                        <ChevronsUpDownIcon className="shrink-0 opacity-50" />
                                                    }>
                                                    <span className="flex min-w-0 items-center gap-2">
                                                        <ProviderAvatar
                                                            provider={
                                                                model?.provider
                                                            }
                                                        />
                                                        <TruncateStart
                                                            title={
                                                                model?.label
                                                            }>
                                                            {model?.label ??
                                                                (id
                                                                    ? "Unavailable model"
                                                                    : "Select a model")}
                                                        </TruncateStart>
                                                    </span>
                                                </Button>
                                            }
                                        />
                                        {id && (!model || model.disabled) && (
                                            <p className="text-warning text-xs">
                                                {model?.label ?? "This model"}{" "}
                                                can no longer run: reconnect its
                                                provider or pick another.
                                            </p>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                        {!enough ? (
                            <p className="text-text-secondary mt-2.5 text-xs">
                                Ultra needs at least three of your own models.
                                You have {usable.length}.{" "}
                                <Link href="/byok" className="text-xs">
                                    Add models in AI providers ↗
                                </Link>
                            </p>
                        ) : (
                            <p className="text-text-tertiary mt-2.5 text-xs">
                                Costs about three Heavy reviews.
                            </p>
                        )}
                        {fallbackInTrio && (
                            <p className="text-warning mt-2 text-xs">
                                The fallback,{" "}
                                {fallback?.label ?? "your fallback"}, is also an
                                Ultra model: if another model fails, its review
                                counts once and Ultra runs with fewer models.
                                Pick a fallback outside the three.
                            </p>
                        )}
                    </>
                )}
            </div>
        </details>
    );
}
