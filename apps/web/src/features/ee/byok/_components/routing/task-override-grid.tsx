"use client";

import { useState } from "react";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import {
    Command,
    CommandEmpty,
    CommandInput,
    CommandItem,
    CommandList,
} from "@components/ui/command";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@components/ui/popover";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@components/ui/tooltip";
import { TruncateStart } from "@components/ui/truncate-start";
import {
    AlertTriangleIcon,
    BotIcon,
    FlaskConicalIcon,
    ChevronsUpDownIcon,
    FileTextIcon,
    GitPullRequestIcon,
    ListChecksIcon,
    MessageSquareIcon,
    ShieldAlertIcon,
    ShieldCheckIcon,
    type LucideIcon,
} from "lucide-react";
import { cn } from "src/core/utils/components";
import { HEAVY_MODE_PLAN_TAG } from "src/features/ee/heavy-mode/plan";

import type { LlmTask } from "../../_types";
import { modelLabelFor, TASK_DESCRIPTIONS } from "../../_utils";
import { ProviderAvatar } from "../provider-avatar";
import { capabilityGate, type SurfacedCapabilities } from "./capability-gate";

/** One selectable model in the connected pool (a BYOKModelConfig projected for
 *  the routing selects). `id` is the BYOKModelConfig.id routing writes. */
export type PoolModel = {
    id: string;
    label: string;
    /** Provider id (from the model's credential) — drives the provider avatar. */
    provider?: string;
    capabilities?: SurfacedCapabilities;
    disabled?: boolean;
    disabledReason?: string;
};

/**
 * A model combobox (Popover + Command) reused for the default/fallback selects
 * and the per-agent pickers. When `gateTask` is set, each option runs the LIVE
 * capability gate (capabilityGate) — an incompatible option is DISABLED with a
 * tooltip explaining why, BEFORE save. The backend StaticTaskStrategy remains
 * the authoritative backstop. Every option row leads with the provider avatar.
 */
export const ModelCombobox = ({
    models,
    value,
    onSelect,
    trigger,
    gateTask,
    note,
    searchPlaceholder = "Search models…",
    emptyLabel = "No model found.",
    defaultOption,
    disabled = false,
}: {
    models: PoolModel[];
    value?: string;
    onSelect: (id: string) => void;
    trigger: React.ReactNode;
    gateTask?: LlmTask;
    /** A ripple note shown at the top of the list — e.g. "Also changes the tasks
     *  that inherit this one" — so the propagation is discoverable before a pick. */
    note?: string;
    searchPlaceholder?: string;
    emptyLabel?: string;
    /** When set, a "reset to inherited" row is rendered at the top of the list —
     *  the single control's way back to the inherited value, so the dropdown both
     *  sets and clears an override. `selected` is true when the row inherits. */
    defaultOption?: { label: string; selected: boolean; onSelect: () => void };
    disabled?: boolean;
}) => {
    const [open, setOpen] = useState(false);
    const [search, setSearch] = useState("");

    return (
        <Popover
            modal
            open={open && !disabled}
            onOpenChange={(next) => {
                if (disabled) return;
                setOpen(next);
                // Reset the filter on close so the list doesn't reopen pre-filtered.
                if (!next) setSearch("");
            }}>
            <PopoverTrigger asChild>{trigger}</PopoverTrigger>
            <PopoverContent align="end" className="w-72 min-w-56 p-0">
                <Command
                    filter={(itemValue, term) => {
                        // The default row always matches so it stays reachable.
                        if (itemValue === "__default__") return 1;
                        const model = models.find((m) => m.id === itemValue);
                        if (!model) return 0;
                        // A stored model can reach the pool without a label;
                        // filter on its id then rather than throw mid-keystroke.
                        return (model.label || model.id || "")
                            .toLowerCase()
                            .includes(term.toLowerCase())
                            ? 1
                            : 0;
                    }}>
                    <CommandInput
                        placeholder={searchPlaceholder}
                        value={search}
                        onValueChange={setSearch}
                    />
                    {note && (
                        <div className="text-text-tertiary border-card-lv2 border-b px-2.5 py-2 text-xs">
                            {note}
                        </div>
                    )}
                    <CommandList className="max-h-56 overflow-y-auto p-1">
                        <CommandEmpty>{emptyLabel}</CommandEmpty>
                        {defaultOption && (
                            <CommandItem
                                value="__default__"
                                onSelect={() => {
                                    defaultOption.onSelect();
                                    setOpen(false);
                                }}>
                                <span
                                    className={
                                        defaultOption.selected
                                            ? "text-primary font-medium"
                                            : "text-text-secondary"
                                    }>
                                    {defaultOption.label}
                                </span>
                            </CommandItem>
                        )}
                        {models.map((model) => {
                            const gate = model.disabled
                                ? {
                                      ok: false,
                                      reason:
                                          model.disabledReason ??
                                          "This model is unavailable.",
                                  }
                                : gateTask
                                  ? capabilityGate(
                                        gateTask,
                                        model.capabilities,
                                        model.label,
                                    )
                                  : { ok: true as const };
                            const selected = model.id === value;

                            const label = (
                                <TruncateStart
                                    title={model.label}
                                    className={cn(
                                        "min-w-0",
                                        !gate.ok
                                            ? "text-text-tertiary"
                                            : selected
                                              ? "text-primary font-medium"
                                              : undefined,
                                    )}>
                                    {model.label || model.id}
                                </TruncateStart>
                            );

                            // The CommandItem must be a DIRECT child of the
                            // list: on every keystroke cmdk re-sorts by moving
                            // each item with `appendChild(item.closest(
                            // "[cmdk-group-items] > *"))`, which is null for an
                            // item wrapped in an element outside a group, and
                            // appendChild(null) threw on the first character.
                            // So the tooltip of a disabled (incompatible)
                            // option lives INSIDE the item, on a span that
                            // opts back into pointer events (the disabled item
                            // itself has none).
                            return (
                                <CommandItem
                                    key={model.id}
                                    value={model.id}
                                    disabled={!gate.ok}
                                    onSelect={() => {
                                        if (!gate.ok) return;
                                        onSelect(model.id);
                                        setOpen(false);
                                    }}>
                                    {gate.ok ? (
                                        <span className="flex min-w-0 items-center gap-2">
                                            <ProviderAvatar
                                                provider={model.provider}
                                            />
                                            {label}
                                        </span>
                                    ) : (
                                        <Tooltip>
                                            <TooltipTrigger asChild>
                                                <span className="pointer-events-auto flex min-w-0 items-center gap-2">
                                                    <AlertTriangleIcon className="text-warning size-3.5 shrink-0" />
                                                    {label}
                                                </span>
                                            </TooltipTrigger>
                                            {gate.reason && (
                                                <TooltipContent className="max-w-64">
                                                    {gate.reason}
                                                </TooltipContent>
                                            )}
                                        </Tooltip>
                                    )}
                                </CommandItem>
                            );
                        })}
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
};

/**
 * One task's model control: a dropdown whose trigger carries state — the
 * resolved model's provider avatar + a solid model name when overridden, or a
 * muted "Use default · X" when it inherits. Routing is FLAT: an un-overridden
 * agent always uses the org DEFAULT (no task→task chaining), so the inherited
 * state is uniformly "Use default". Reused by every agent card.
 */
export const TaskModelControl = ({
    task,
    models,
    defaultModelId,
    taskOverrides,
    onChange,
    disabled = false,
    compact = false,
    label,
}: {
    task: LlmTask;
    models: PoolModel[];
    defaultModelId?: string;
    taskOverrides: Partial<Record<LlmTask, string>>;
    onChange: (task: LlmTask, modelId: string | undefined) => void;
    disabled?: boolean;
    compact?: boolean;
    label?: string;
}) => {
    // Flat inheritance: with no override of its own, the task runs the org default.
    const inheritedId = defaultModelId;
    const rawOverrideId = taskOverrides[task];
    // An override equal to the default is redundant — treat it as inherited so
    // "override" and "use default" never look identical (and never re-pins).
    const overrideId =
        rawOverrideId && rawOverrideId !== inheritedId
            ? rawOverrideId
            : undefined;
    const overrideModel = models.find((m) => m.id === overrideId);
    const isCustom = !!overrideId;
    const effectiveModel = models.find(
        (m) => m.id === (overrideId ?? inheritedId),
    );
    const gate =
        overrideId && !overrideModel
            ? {
                  ok: false,
                  reason: "This saved model is no longer connected. Choose a model or use the default.",
              }
            : effectiveModel?.disabled
              ? { ok: false, reason: effectiveModel.disabledReason }
              : effectiveModel
                ? capabilityGate(
                      task,
                      effectiveModel.capabilities,
                      effectiveModel.label,
                  )
                : { ok: true as const };

    // What actually runs — used for the avatar so the user sees the resolved
    // provider even when the value is inherited.
    const inheritedLabel = modelLabelFor(models, inheritedId);
    const inheritedOptionLabel = `Use default · ${inheritedLabel}`;
    const triggerLabel = isCustom
        ? (overrideModel?.label ?? "Unavailable model")
        : inheritedOptionLabel;

    // The default model is already reachable via the "Use default" row — don't
    // ALSO list it as a standalone pick (picking it explicitly just collapses
    // back to inherited anyway).
    const pickableModels = models.filter((m) => m.id !== defaultModelId);

    return (
        <div className="flex max-w-full min-w-0 items-center gap-2">
            {!gate.ok && (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <span className="inline-flex" tabIndex={0}>
                            <AlertTriangleIcon className="text-warning size-4" />
                        </span>
                    </TooltipTrigger>
                    <TooltipContent className="max-w-64">
                        {gate.reason}
                    </TooltipContent>
                </Tooltip>
            )}
            <ModelCombobox
                models={pickableModels}
                disabled={disabled}
                value={overrideId}
                gateTask={task}
                onSelect={(id) => onChange(task, id)}
                defaultOption={{
                    label: inheritedOptionLabel,
                    selected: !isCustom,
                    onSelect: () => onChange(task, undefined),
                }}
                trigger={
                    <Button
                        variant="helper"
                        size={compact ? "sm" : "md"}
                        role="combobox"
                        aria-label={label}
                        disabled={disabled}
                        className={
                            compact
                                ? cn(
                                      "min-h-9 w-full min-w-0 justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors",
                                      isCustom
                                          ? "bg-card-lv2 border-card-lv3/70 text-text-primary border font-medium"
                                          : "bg-card-lv2/35 border-card-lv3/45 text-text-secondary hover:bg-card-lv2/70 hover:border-card-lv3/70 border font-normal",
                                  )
                                : "w-full max-w-full min-w-0 justify-between gap-2 sm:min-w-56"
                        }
                        rightIcon={
                            <ChevronsUpDownIcon className="-mr-1 shrink-0 opacity-50" />
                        }>
                        <span className="flex min-w-0 items-center gap-2">
                            <ProviderAvatar
                                provider={effectiveModel?.provider}
                            />
                            <TruncateStart
                                title={triggerLabel}
                                className={
                                    isCustom
                                        ? "text-text-primary"
                                        : compact
                                          ? "text-text-secondary"
                                          : "text-text-tertiary font-normal"
                                }>
                                {triggerLabel}
                            </TruncateStart>
                        </span>
                    </Button>
                }
            />
        </div>
    );
};

/** Each agent uses the existing task model control and default inheritance. */
type AgentCard = {
    task: LlmTask;
    Icon: LucideIcon;
    title: string;
    /** Overrides the task's default description — used where the card title isn't
     *  the raw task name (e.g. "Kody Rules" fronting the kodyRulesReview task). */
    desc?: string;
    /** Sub-rows, each routing its own task under the card's identity. */
    rows?: { task: LlmTask; label: string }[];
};

const AGENT_CARDS: AgentCard[] = [
    {
        task: "riskAssessment",
        Icon: ShieldCheckIcon,
        title: "Risk Assessment",
    },
    {
        // One card, one model per review mode: Balanced keeps the codeReview
        // task every existing override already points at; Heavy is its own.
        task: "codeReview",
        Icon: GitPullRequestIcon,
        title: "Code Review",
        rows: [
            { task: "codeReview", label: "Model for Balanced" },
            { task: "codeReviewHeavy", label: "Model for Heavy" },
        ],
    },
    {
        // Kody Rules routes ONE user-configurable task (kodyRulesReview) — rule
        // generation always inherits the default (TASK_ROUTING_FALLBACK →
        // codeReview). So it's a plain card, not a group with a lone "Review"
        // sub-row that read as redundant.
        task: "kodyRulesReview",
        Icon: ListChecksIcon,
        title: "Kody Rules",
        desc: "Applies your curated code-style rule packs.",
    },
    {
        task: "prSummary",
        Icon: FileTextIcon,
        title: "PR Summary",
    },
    {
        task: "conversation",
        Icon: MessageSquareIcon,
        title: "Conversation",
    },
    {
        task: "businessValidation",
        Icon: ShieldCheckIcon,
        title: "Business Rules",
    },
    {
        // Each custom agent can still pin its own model on its page; these
        // cards are the default every agent without one uses.
        task: "customAgent",
        Icon: BotIcon,
        title: "Custom Agents",
    },
    {
        task: "securityScan",
        Icon: ShieldAlertIcon,
        title: "Deep scan",
    },
    {
        task: "runtime",
        Icon: FlaskConicalIcon,
        title: "Kody Runtime",
    },
];

const IconTile = ({ Icon }: { Icon: LucideIcon }) => (
    <span className="bg-card-lv2 text-text-secondary flex size-9 shrink-0 items-center justify-center rounded-lg">
        <Icon className="size-4" />
    </span>
);

/**
 * The "Per agent" cards. Each Kody task is a card: an identity (icon + name +
 * one-line description) and a model control that carries its own state via the
 * provider avatar + value. Kody Rules groups its Review + Generation sub-rows in
 * one card. Backend is untouched — each control still writes taskOverrides[task].
 */
export const TaskOverrideGrid = ({
    heavyPlanAllowed = true,
    tasks,
    disabled = false,
    ...props
}: {
    models: PoolModel[];
    defaultModelId?: string;
    taskOverrides: Partial<Record<LlmTask, string>>;
    onChange: (task: LlmTask, modelId: string | undefined) => void;
    /** Heavy runs on Teams and Enterprise only; elsewhere its row is locked. */
    heavyPlanAllowed?: boolean;
    tasks?: LlmTask[];
    disabled?: boolean;
}) => {
    return (
        <div className="flex flex-col gap-3">
            {AGENT_CARDS.filter(
                (card) => !tasks || tasks.includes(card.task),
            ).map((card) => (
                <div
                    key={card.task}
                    data-routing-anchor={`task:${card.task}`}
                    className="border-card-lv3/50 bg-card-lv1 flex scroll-mt-4 flex-col gap-3 rounded-xl border p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-3">
                            <IconTile Icon={card.Icon} />
                            <div className="flex min-w-0 flex-col">
                                <span className="text-text-primary text-sm font-medium">
                                    {card.title}
                                </span>
                                <span className="text-text-tertiary text-xs">
                                    {card.desc ?? TASK_DESCRIPTIONS[card.task]}
                                </span>
                            </div>
                        </div>
                        {!card.rows && (
                            <TaskModelControl
                                task={card.task}
                                disabled={disabled}
                                {...props}
                            />
                        )}
                    </div>
                    {card.rows?.map((row) => (
                        <div
                            key={row.task}
                            data-routing-anchor={
                                row.task === card.task
                                    ? undefined
                                    : `task:${row.task}`
                            }
                            className="border-card-lv3/50 flex flex-wrap items-center justify-between gap-3 border-t pt-3">
                            <span className="text-text-primary flex items-center gap-2 text-sm">
                                {row.label}
                                {row.task === "codeReviewHeavy" &&
                                    !heavyPlanAllowed && (
                                        <Badge>{HEAVY_MODE_PLAN_TAG}</Badge>
                                    )}
                            </span>
                            {row.task === "codeReviewHeavy" &&
                            !heavyPlanAllowed ? (
                                <span className="text-text-tertiary text-xs">
                                    Heavy mode is on the Teams and Enterprise
                                    plans.
                                </span>
                            ) : (
                                <TaskModelControl
                                    task={row.task}
                                    disabled={disabled}
                                    {...props}
                                />
                            )}
                        </div>
                    ))}
                </div>
            ))}
        </div>
    );
};
