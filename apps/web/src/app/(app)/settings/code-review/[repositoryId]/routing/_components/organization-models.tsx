"use client";

import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import { Card, CardContent, CardHeader } from "@components/ui/card";
import { Heading } from "@components/ui/heading";
import { Link } from "@components/ui/link";
import { Spinner } from "@components/ui/spinner";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@components/ui/tooltip";
import { TruncateStart } from "@components/ui/truncate-start";
import {
    ArrowUpRight,
    ChevronRightIcon,
    ChevronsUpDownIcon,
    Undo2,
} from "lucide-react";
import { useFeatureFlags } from "src/app/(app)/settings/_components/context";
import { isReleasedTo } from "src/core/config/feature-flags";
import { ProviderAvatar } from "src/features/ee/byok/_components/provider-avatar";
import {
    ModelCombobox,
    TaskModelControl,
    TaskOverrideGrid,
} from "src/features/ee/byok/_components/routing/task-override-grid";
import type { LlmTask } from "src/features/ee/byok/_types";
import { UltraModelsRow } from "src/features/ee/ultra-review/ultra-models-row";

import type { OrganizationRoutingController } from "./use-organization-routing";

const primaryTasks: {
    task: "riskAssessment" | "codeReview" | "codeReviewHeavy" | "runtime";
    label: string;
    title: string;
}[] = [
    {
        task: "riskAssessment",
        label: "Risk assessment model",
        title: "Risk assessment",
    },
    { task: "codeReview", label: "Balanced model", title: "Balanced review" },
    {
        task: "codeReviewHeavy",
        label: "Heavy model",
        title: "Heavy review",
    },
    { task: "runtime", label: "Proof model", title: "Proof" },
];

const otherTasks: LlmTask[] = [
    "kodyRulesReview",
    "ruleGeneration",
    "prSummary",
    "conversation",
    "businessValidation",
    "customAgent",
    "securityScan",
];

const rowClass =
    "flex flex-wrap items-center justify-between gap-x-6 gap-y-2.5 px-5 py-3.5 sm:px-6";

export function OrganizationModels({
    controller,
    heavyAllowed,
    ultraAllowed = false,
    canEdit,
}: {
    controller: OrganizationRoutingController;
    heavyAllowed: boolean;
    ultraAllowed?: boolean;
    canEdit: boolean;
}) {
    const { pool, routing } = controller;
    // In alpha: outside it, the Ultra models are not offered.
    const flags = useFeatureFlags();
    const ultraEnabled = flags.ultraReview === true;
    const runtimeEnabled = isReleasedTo("kodyRuntime", flags);
    const tasks = runtimeEnabled
        ? primaryTasks
        : primaryTasks.filter(({ task }) => task !== "runtime");
    const single = pool.length === 1;
    const editable = canEdit && controller.canEdit;
    const defaultModel = pool.find(
        (model) => model.id === routing.defaultModelId,
    );
    const fallbackModel = pool.find(
        (model) => model.id === routing.fallbackModelId,
    );
    const customTaskCount = tasks.filter(({ task }) => {
        const override = routing.taskOverrides?.[task];
        return !!override && override !== routing.defaultModelId;
    }).length;

    return (
        <Card
            color="lv1"
            role="region"
            aria-label="Models"
            className="border-card-lv3/60 border">
            <CardHeader className="border-card-lv3/45 flex-row flex-wrap items-start justify-between gap-4 border-b px-5 py-4 sm:px-6">
                <div className="flex flex-col gap-0.5">
                    <Heading variant="h3">Models</Heading>
                    <p className="text-text-secondary text-sm">
                        Organization defaults and optional per-task overrides.
                    </p>
                </div>
                <Link
                    href="/byok"
                    noHoverUnderline
                    className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors">
                    Manage AI providers
                    <ArrowUpRight className="size-3.5" />
                </Link>
            </CardHeader>
            <CardContent className="p-0">
                {controller.loading ? (
                    <div className="px-5 py-6 sm:px-6">
                        <Spinner />
                    </div>
                ) : controller.error ? (
                    <div
                        role="alert"
                        className="flex flex-wrap items-center gap-3 px-5 py-5 text-sm sm:px-6">
                        <p>Could not load organization models.</p>
                        <Button
                            type="button"
                            size="sm"
                            variant="helper"
                            onClick={() => controller.refetch()}>
                            Retry
                        </Button>
                    </div>
                ) : (
                    <>
                        <div className="divide-card-lv3/45 divide-y text-sm">
                            <div
                                data-routing-anchor="default"
                                className={rowClass}>
                                <div className="min-w-0 flex-1">
                                    <p className="text-text-primary font-medium">
                                        Default model
                                    </p>
                                    <p className="text-text-tertiary mt-0.5 text-xs">
                                        Used by every task unless overridden
                                        below.
                                    </p>
                                </div>
                                <div className="w-full shrink-0 sm:w-64">
                                    <ModelCombobox
                                        models={pool}
                                        value={routing.defaultModelId}
                                        disabled={
                                            !editable ||
                                            (single && !!defaultModel)
                                        }
                                        onSelect={controller.setDefault}
                                        trigger={
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="helper"
                                                role="combobox"
                                                aria-label="Default model"
                                                disabled={
                                                    !editable ||
                                                    (single && !!defaultModel)
                                                }
                                                className="bg-card-lv2 border-card-lv3/70 text-text-primary min-h-9 w-full justify-between rounded-lg border px-2.5 py-1.5 text-[13px] font-medium"
                                                rightIcon={
                                                    <ChevronsUpDownIcon className="shrink-0 opacity-50" />
                                                }>
                                                <span className="flex min-w-0 items-center gap-2">
                                                    <ProviderAvatar
                                                        provider={
                                                            defaultModel?.provider
                                                        }
                                                    />
                                                    <TruncateStart
                                                        title={
                                                            defaultModel?.label
                                                        }>
                                                        {defaultModel?.label ??
                                                            "Select a connected model"}
                                                    </TruncateStart>
                                                </span>
                                            </Button>
                                        }
                                    />
                                </div>
                            </div>
                            <div
                                data-routing-anchor="fallback"
                                className={rowClass}>
                                <div className="min-w-0 flex-1">
                                    <p className="text-text-primary font-medium">
                                        Fallback model
                                    </p>
                                    <p className="text-text-tertiary mt-0.5 text-xs">
                                        Used when the selected model fails.
                                    </p>
                                </div>
                                <div className="w-full shrink-0 sm:w-64">
                                    <ModelCombobox
                                        models={pool.filter(
                                            (model) =>
                                                model.id !==
                                                routing.defaultModelId,
                                        )}
                                        value={routing.fallbackModelId}
                                        disabled={
                                            !editable ||
                                            (single && !routing.fallbackModelId)
                                        }
                                        onSelect={controller.setFallback}
                                        defaultOption={{
                                            label: "None",
                                            selected: !routing.fallbackModelId,
                                            onSelect: () =>
                                                controller.setFallback(
                                                    undefined,
                                                ),
                                        }}
                                        trigger={
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="helper"
                                                role="combobox"
                                                aria-label="Fallback model"
                                                disabled={
                                                    !editable ||
                                                    (single &&
                                                        !routing.fallbackModelId)
                                                }
                                                className="bg-card-lv2 border-card-lv3/70 text-text-primary min-h-9 w-full justify-between rounded-lg border px-2.5 py-1.5 text-[13px] font-medium"
                                                rightIcon={
                                                    <ChevronsUpDownIcon className="shrink-0 opacity-50" />
                                                }>
                                                <span className="flex min-w-0 items-center gap-2">
                                                    <ProviderAvatar
                                                        provider={
                                                            fallbackModel?.provider
                                                        }
                                                    />
                                                    <TruncateStart
                                                        title={
                                                            fallbackModel?.label
                                                        }>
                                                        {fallbackModel?.label ??
                                                            (routing.fallbackModelId
                                                                ? "Unavailable model"
                                                                : "None")}
                                                    </TruncateStart>
                                                </span>
                                            </Button>
                                        }
                                    />
                                </div>
                            </div>
                        </div>

                        <div className="border-card-lv3/45 bg-background/40 text-text-tertiary flex items-center justify-between gap-4 border-y px-5 py-2 text-[11px] font-semibold tracking-wider uppercase sm:px-6">
                            <span>Task overrides</span>
                            <span className="font-medium tracking-normal normal-case">
                                {customTaskCount === 0
                                    ? "All tasks use default"
                                    : `${customTaskCount} overridden${defaultModel?.label ? ` · others use ${defaultModel.label}` : ""}`}
                            </span>
                        </div>

                        <div className="divide-card-lv3/45 divide-y text-sm">
                            {tasks.map(({ task, label, title }) => {
                                const overrideId =
                                    routing.taskOverrides?.[task];
                                const isCustom =
                                    !!overrideId &&
                                    overrideId !== routing.defaultModelId;
                                const fallbackDiffers =
                                    task !== "runtime" &&
                                    controller.effectiveModel(task).modelId !==
                                        (overrideId ?? routing.defaultModelId);

                                return (
                                    <div
                                        key={task}
                                        data-routing-anchor={`task:${task}`}
                                        className={rowClass}>
                                        <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span className="text-text-primary font-medium">
                                                    {title}
                                                </span>
                                                {isCustom && (
                                                    <div className="flex items-center gap-2">
                                                        <Tooltip>
                                                            <TooltipTrigger
                                                                asChild>
                                                                <Badge
                                                                    variant="primary-dark"
                                                                    className="cursor-default px-2 py-1 text-[10px]">
                                                                    Overridden
                                                                </Badge>
                                                            </TooltipTrigger>
                                                            <TooltipContent>
                                                                <p>
                                                                    Overrides
                                                                    the default
                                                                    model.
                                                                </p>
                                                            </TooltipContent>
                                                        </Tooltip>
                                                        {editable && (
                                                            <button
                                                                type="button"
                                                                aria-label={`Revert ${title} to default model`}
                                                                title="Revert to default model"
                                                                onClick={() =>
                                                                    controller.setTask(
                                                                        task,
                                                                        undefined,
                                                                    )
                                                                }
                                                                className="text-text-secondary hover:text-text-primary cursor-pointer rounded-md p-0.5 transition-colors">
                                                                <Undo2 className="h-4 w-4" />
                                                            </button>
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                            {fallbackDiffers && (
                                                <p className="text-text-secondary mt-0.5 text-xs">
                                                    Uses{" "}
                                                    {
                                                        controller.effectiveModel(
                                                            task,
                                                        ).label
                                                    }
                                                </p>
                                            )}
                                        </div>
                                        {task === "codeReviewHeavy" &&
                                        !heavyAllowed ? (
                                            <p className="text-text-tertiary text-xs">
                                                Available on Teams and
                                                Enterprise.
                                            </p>
                                        ) : (
                                            <div className="w-full shrink-0 sm:w-64">
                                                <TaskModelControl
                                                    compact
                                                    task={task}
                                                    label={label}
                                                    models={pool}
                                                    defaultModelId={
                                                        routing.defaultModelId
                                                    }
                                                    taskOverrides={
                                                        routing.taskOverrides ??
                                                        {}
                                                    }
                                                    onChange={
                                                        controller.setTask
                                                    }
                                                    disabled={
                                                        !editable ||
                                                        (single && !overrideId)
                                                    }
                                                />
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>

                        {ultraEnabled && (
                            <UltraModelsRow
                                pool={pool}
                                ultraModelIds={routing.ultraModelIds}
                                fallbackModelId={routing.fallbackModelId}
                                planAllowed={ultraAllowed}
                                editable={editable}
                                onSelect={controller.setUltraModel}
                            />
                        )}

                        <OtherTaskModels
                            controller={controller}
                            heavyAllowed={heavyAllowed}
                            canEdit={canEdit}
                        />

                        {(single || !canEdit || controller.validationError) && (
                            <div className="border-card-lv3/45 space-y-1.5 border-t px-5 py-3.5 sm:px-6">
                                {single && (
                                    <p className="text-text-secondary text-xs">
                                        One connected model. Add another in AI
                                        providers to use separate models.
                                    </p>
                                )}
                                {!canEdit && (
                                    <p className="text-text-secondary text-xs">
                                        Organization permission is required to
                                        edit models.
                                    </p>
                                )}
                                {controller.validationError && (
                                    <p
                                        role="alert"
                                        className="text-danger text-sm">
                                        {controller.validationError}
                                    </p>
                                )}
                            </div>
                        )}
                    </>
                )}
            </CardContent>
        </Card>
    );
}

function OtherTaskModels({
    controller,
    heavyAllowed,
    canEdit,
}: {
    controller: OrganizationRoutingController;
    heavyAllowed: boolean;
    canEdit: boolean;
}) {
    const { pool, routing } = controller;
    const deepScanEnabled = isReleasedTo("deepScan", useFeatureFlags());
    const tasks = deepScanEnabled
        ? otherTasks
        : otherTasks.filter((task) => task !== "securityScan");
    const single = pool.length === 1;
    const editable = canEdit && controller.canEdit;
    const customCount = tasks.filter((task) => {
        const override = routing.taskOverrides?.[task];
        return !!override && override !== routing.defaultModelId;
    }).length;

    return (
        <>
            {controller.ready && (
                <details className="group border-card-lv3/45 border-t">
                    <summary className="hover:bg-card-lv2/30 focus-visible:bg-card-lv2/50 focus-visible:ring-primary-light/40 flex cursor-pointer list-none flex-wrap items-center justify-between gap-3 px-5 py-3.5 text-sm outline-none transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-inset sm:px-6 [&::-webkit-details-marker]:hidden">
                        <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                            <ChevronRightIcon
                                aria-hidden
                                className="text-text-tertiary size-4 shrink-0 transition-transform group-open:rotate-90"
                            />
                            <span className="text-text-primary font-medium">
                                Other task models
                            </span>
                            <span className="text-text-tertiary text-xs">
                                Kody Rules, PR summary, conversation, business
                                rules, custom agents
                            </span>
                        </span>
                        <span className="text-text-tertiary text-xs">
                            {customCount === 0
                                ? "All default"
                                : `${customCount} overridden`}
                        </span>
                    </summary>
                    <div className="bg-background/35 border-card-lv3/35 border-t px-5 py-4 sm:px-6">
                        <TaskOverrideGrid
                            tasks={tasks}
                            models={pool}
                            defaultModelId={routing.defaultModelId}
                            taskOverrides={routing.taskOverrides ?? {}}
                            onChange={controller.setTask}
                            heavyPlanAllowed={heavyAllowed}
                            disabled={
                                !editable ||
                                (single &&
                                    !tasks.some(
                                        (task) => routing.taskOverrides?.[task],
                                    ))
                            }
                        />
                    </div>
                </details>
            )}
        </>
    );
}
