"use client";

import { useEffect } from "react";
import {
    Collapsible,
    CollapsibleContent,
    CollapsibleIndicator,
    CollapsibleTrigger,
} from "@components/ui/collapsible";
import { FormControl } from "@components/ui/form-control";
import { Input } from "@components/ui/input";
import { Separator } from "@components/ui/separator";
import { Textarea } from "@components/ui/textarea";
import * as ToggleGroup from "@radix-ui/react-toggle-group";
import { useModelCapabilities } from "@services/organizationParameters/hooks";
import {
    BrainCircuitIcon,
    ExternalLinkIcon,
    LockIcon,
    Settings2Icon,
} from "lucide-react";
import { Controller, useFormContext, useWatch } from "react-hook-form";

import type { EditKeyForm } from "../_types";
import { ADVANCED_FIELDS } from "./credential-forms";

const THINKING_OPTIONS = [
    { value: "none", label: "Off" },
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High" },
    { value: "custom", label: "Custom" },
] as const;

// Last-resort fallback only — every registered provider now ships its own
// model-correct example (caps.reasoningOverrideExample), so this shows solely
// while capabilities are still loading or for an unrecognized provider. Kept
// shape-neutral so it never suggests a provider-specific block that would 400.
const DEFAULT_REASONING_OVERRIDE_EXAMPLE = `{\n  "reasoning": { "effort": "high" }\n}`;

const NumberField = ({
    name,
    label,
    placeholder,
    helper,
}: {
    name: keyof EditKeyForm;
    label: string;
    placeholder: string;
    helper: string;
}) => {
    const { control } = useFormContext<EditKeyForm>();

    return (
        <Controller
            name={name}
            control={control}
            render={({ field, fieldState }) => (
                <FormControl.Root>
                    <FormControl.Label htmlFor={name}>
                        {label}
                    </FormControl.Label>
                    <FormControl.Input>
                        <Input
                            id={name}
                            type="number"
                            min={0}
                            step={name === "temperature" ? 0.1 : 1}
                            max={name === "temperature" ? 2 : undefined}
                            placeholder={placeholder}
                            error={fieldState.error}
                            value={
                                typeof field.value === "number"
                                    ? field.value
                                    : ""
                            }
                            onChange={(e) => {
                                const val = e.target.value;
                                const num =
                                    name === "temperature"
                                        ? parseFloat(val)
                                        : parseInt(val, 10);
                                field.onChange(
                                    val === "" || Number.isNaN(num)
                                        ? null
                                        : num,
                                );
                            }}
                        />
                    </FormControl.Input>
                    <FormControl.Helper>{helper}</FormControl.Helper>
                    <FormControl.Error>
                        {fieldState.error?.message}
                    </FormControl.Error>
                </FormControl.Root>
            )}
        />
    );
};

export const ByokAdvancedSettings = ({
    defaultOpen = false,
}: {
    defaultOpen?: boolean;
}) => {
    const { control, setValue } = useFormContext<EditKeyForm>();
    // useWatch (a hook), not watch(): the React Compiler is enabled for this
    // app and memoizes `watch("name")` — a plain call on a stable function
    // with a constant argument — so its result froze at the first render and
    // the Custom textarea never appeared when the toggle changed.
    const currentEffort = useWatch({ control, name: "reasoningEffort" });
    const configOverride = useWatch({
        control,
        name: "reasoningConfigOverride",
    });
    const isCustom = currentEffort === "custom";
    const currentProvider = useWatch({ control, name: "provider" });
    const currentModel = useWatch({ control, name: "model" });
    // Provider-specific advanced fields (e.g. OpenRouter upstream pinning) come
    // from the registry — no `provider === "x"` branch in this shared component.
    const AdvancedFields = currentProvider
        ? ADVANCED_FIELDS[currentProvider]
        : undefined;

    // Per-model capabilities come from the PROVIDER module (server-side), never a
    // hand-coded web mirror — so which models reject temperature / can reason, and
    // the Custom-override example, are owned in one place the community contributes
    // to. Until the answer arrives we stay permissive (show temperature, allow
    // reasoning) to avoid a flicker that hides a valid field.
    const { data: caps } = useModelCapabilities({
        provider: currentProvider,
        model: currentModel,
        enabled: !!currentProvider && !!currentModel,
    });

    // The Custom reasoning-override example is the provider's own (module-owned);
    // fall back to a generic enabled-thinking shape until/if none is provided.
    const customPlaceholder =
        caps?.reasoningOverrideExample ?? DEFAULT_REASONING_OVERRIDE_EXAMPLE;

    // Temperature: one policy from the provider drives the field's three states.
    //   - unsupported → hide it AND clear the stored value (a config saved before
    //     the model switched would otherwise 400 — OpenAI gpt-5/o-series, Claude 4.7+).
    //   - fixed → lock it to the one sound value AND correct any other stored value
    //     (e.g. a legacy 0) so the saved config matches what the model runs at
    //     (always-thinking Anthropic-protocol: Kimi k2.7-code/k3, GLM-5.3 → 1).
    //   - adjustable → editable (the default).
    // A few models scope the temperature constraint to thinking MODE rather than
    // to the model (DeepSeek accepts one with reasoning off, rejects it with
    // reasoning on), so the server sends BOTH answers in the same response and
    // the choice is made here. This is a selection, not a rule: which models and
    // in which direction stays owned by the provider module.
    const temperature =
        currentEffort === "none" && caps?.temperatureWhenReasoningOff
            ? caps.temperatureWhenReasoningOff
            : caps?.temperature;
    const temperatureUnsupported = temperature?.kind === "unsupported";
    const temperatureFixedAt =
        temperature?.kind === "fixed" ? temperature.value : undefined;
    const currentTemperature = useWatch({ control, name: "temperature" });
    useEffect(() => {
        if (temperatureUnsupported && currentTemperature !== null) {
            setValue("temperature", null, { shouldDirty: true });
        } else if (
            temperatureFixedAt != null &&
            currentTemperature !== temperatureFixedAt
        ) {
            setValue("temperature", temperatureFixedAt, { shouldDirty: true });
        }
    }, [
        temperatureUnsupported,
        temperatureFixedAt,
        currentTemperature,
        setValue,
    ]);

    // Reasoning: the toggle mirrors what the model can actually do. When the model
    // can't reason, lock it to Off; when it can but only at certain levels (e.g.
    // gpt-5 → medium/high), disable the invalid ones. An effort that becomes
    // invalid after a model switch is cleared so we never submit one the provider
    // rejects.
    const reasoningUnsupported = !!caps && !caps.supportsReasoning;
    const allowedLevels = caps?.reasoningOptions ?? [];
    // Always reasons and cannot be turned off: Off is not a choice. With
    // levels (MiniMax M3.1 on the Anthropic protocol) they are offered; with
    // none, there is nothing to pick (#2036). `reasoningAlwaysOn` is the
    // form's existing no-level/no-level-sent distinction; `reasoningOffUnavailable`
    // covers every model that refuses Off, including those that still take levels.
    const alwaysOn = !!caps?.reasoningAlwaysOn;
    const reasoningOffUnavailable = !!caps?.reasoningOffUnavailable;
    const showsLevels = !alwaysOn || allowedLevels.length > 0;
    const isLevelAllowed = (value: string) =>
        (value === "none" && !reasoningOffUnavailable) ||
        value === "custom" ||
        (value !== "none" && allowedLevels.length === 0) ||
        allowedLevels.includes(value as "low" | "medium" | "high");
    useEffect(() => {
        if (!caps) return;
        if (reasoningUnsupported && currentEffort) {
            setValue("reasoningEffort", null, { shouldDirty: true });
            setValue("reasoningConfigOverride", null, { shouldDirty: true });
            return;
        }
        // A saved level the model no longer accepts (e.g. "low" on a gpt-5) →
        // back to Off; an Off on a model that cannot be turned off → unset,
        // its own default. Custom is a free-form override, left untouched.
        if (
            currentEffort &&
            currentEffort !== "custom" &&
            (currentEffort !== "none" || reasoningOffUnavailable) &&
            !isLevelAllowed(currentEffort)
        ) {
            setValue("reasoningEffort", null, { shouldDirty: true });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [caps, reasoningUnsupported, currentEffort, setValue]);

    return (
        <Collapsible
            defaultOpen={defaultOpen}
            className="border-card-lv2 rounded-lg border">
            <CollapsibleTrigger asChild>
                <button
                    type="button"
                    className="text-text-secondary hover:text-text-primary hover:bg-card-lv2/40 flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-sm font-medium transition-colors data-[state=open]:rounded-b-none">
                    <span className="flex items-center gap-2">
                        <Settings2Icon className="size-4" />
                        Advanced settings
                    </span>
                    <CollapsibleIndicator />
                </button>
            </CollapsibleTrigger>

            <CollapsibleContent>
                <div className="border-card-lv2 flex flex-col gap-5 border-t px-3 pt-4">
                    {/* ── Thinking / Reasoning ──────────────── */}
                    <div className="flex flex-col gap-3">
                        <div className="flex items-center gap-2">
                            <BrainCircuitIcon className="text-text-secondary size-4" />
                            <span className="text-text-primary text-sm font-medium">
                                Thinking / Reasoning
                            </span>
                        </div>

                        {/* A model that always reasons with no level to send
                            has nothing to pick: a toggle would show Off
                            selected over "always reasons". The copy below
                            says what happens instead. */}
                        {showsLevels && (
                            <Controller
                                name="reasoningEffort"
                                control={control}
                                render={({ field }) => (
                                    <ToggleGroup.Root
                                        type="single"
                                        className="bg-card-lv2 grid grid-cols-5 gap-px overflow-hidden rounded-lg p-0.5"
                                        value={
                                            field.value === "none" &&
                                            reasoningOffUnavailable
                                                ? ""
                                                : (field.value ??
                                                  (configOverride
                                                      ? "custom"
                                                      : reasoningOffUnavailable
                                                        ? ""
                                                        : "none"))
                                        }
                                        onValueChange={(value) => {
                                            // Clicking the picked level again
                                            // unpicks it. With Off locked, that
                                            // is the only way back to the
                                            // model's default (#2795 review);
                                            // elsewhere Off is the way back.
                                            // Custom stays: unpicked, its JSON
                                            // box would go and the next save
                                            // would delete the override.
                                            if (!value) {
                                                if (
                                                    reasoningOffUnavailable &&
                                                    field.value !== "custom"
                                                ) {
                                                    field.onChange(null);
                                                }
                                                return;
                                            }
                                            // "Off" MUST persist as the explicit
                                            // 'none' effort — mapping it to null made
                                            // it indistinguishable from "unset", which
                                            // the read resolves to the catalog default
                                            // (medium), so Off could never be saved.
                                            field.onChange(value);
                                        }}>
                                        {THINKING_OPTIONS.map((opt) => {
                                            // Off is available unless the model
                                            // always reasons; every other option is
                                            // gated by the model's declared
                                            // reasoning support + valid levels.
                                            const disabled =
                                                opt.value === "none"
                                                    ? reasoningOffUnavailable
                                                    : reasoningUnsupported ||
                                                      !isLevelAllowed(
                                                          opt.value,
                                                      );
                                            return (
                                                <ToggleGroup.Item
                                                    key={opt.value}
                                                    value={opt.value}
                                                    disabled={disabled}
                                                    className="text-text-secondary hover:text-text-primary data-[state=on]:bg-background data-[state=on]:text-primary data-[state=on]:ring-primary/40 disabled:hover:text-text-secondary rounded-md px-2 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 data-[state=on]:shadow-sm data-[state=on]:ring-1">
                                                    {opt.label}
                                                </ToggleGroup.Item>
                                            );
                                        })}
                                    </ToggleGroup.Root>
                                )}
                            />
                        )}

                        {reasoningOffUnavailable && !reasoningUnsupported && (
                            <p className="text-text-tertiary text-xs">
                                This model always reasons, so it can&apos;t be
                                turned off. With no level picked, it runs at the{" "}
                                {caps?.sendsDefaultReasoningLevel
                                    ? "default level the app picks"
                                    : "model's own default"}
                                .
                            </p>
                        )}

                        {reasoningUnsupported &&
                            (caps?.reasoningAlwaysOn ? (
                                <p className="text-text-tertiary text-xs">
                                    This model always reasons. Its level
                                    can&apos;t be set on this endpoint, so it
                                    runs at the model&apos;s own default.
                                </p>
                            ) : (
                                <p className="text-text-tertiary text-xs">
                                    This model doesn&apos;t support reasoning —
                                    it always runs without a thinking budget.
                                </p>
                            ))}

                        {isCustom && (
                            <Controller
                                name="reasoningConfigOverride"
                                control={control}
                                render={({ field, fieldState }) => (
                                    <FormControl.Root>
                                        <FormControl.Input>
                                            <Textarea
                                                className="font-mono text-xs leading-relaxed"
                                                rows={4}
                                                placeholder={customPlaceholder}
                                                value={field.value ?? ""}
                                                onChange={(e) =>
                                                    field.onChange(
                                                        e.target.value || null,
                                                    )
                                                }
                                            />
                                        </FormControl.Input>
                                        <FormControl.Helper>
                                            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                                <span>
                                                    Paste the options directly —
                                                    Kodus wraps them under the
                                                    active provider&apos;s
                                                    namespace automatically.
                                                </span>
                                                <a
                                                    href="https://docs.kodus.io/how_to_use/en/byok#custom-json-override"
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                    className="text-primary-light inline-flex items-center gap-1 hover:underline">
                                                    See examples
                                                    <ExternalLinkIcon
                                                        size={11}
                                                    />
                                                </a>
                                            </span>
                                        </FormControl.Helper>
                                        <FormControl.Error>
                                            {fieldState.error?.message}
                                        </FormControl.Error>
                                    </FormControl.Root>
                                )}
                            />
                        )}

                        {!isCustom &&
                            currentEffort &&
                            currentEffort !== "none" && (
                                <p className="text-text-tertiary text-xs">
                                    Mapped automatically to your provider
                                    (Claude extended thinking, Gemini thinking
                                    level, OpenAI reasoning effort).
                                </p>
                            )}
                    </div>

                    <Separator className="bg-card-lv2" />

                    {/* ── Model Parameters ──────────────────── */}
                    <div className="grid grid-cols-2 gap-4">
                        {temperatureFixedAt != null ? (
                            <FormControl.Root>
                                <FormControl.Label htmlFor="temperature">
                                    Temperature
                                </FormControl.Label>
                                <FormControl.Input>
                                    <Input
                                        id="temperature"
                                        type="number"
                                        value={temperatureFixedAt}
                                        readOnly
                                        disabled
                                        leftIcon={<LockIcon />}
                                    />
                                </FormControl.Input>
                                <FormControl.Helper>
                                    This model always reasons, and the protocol
                                    requires temperature {temperatureFixedAt}{" "}
                                    while thinking — so it&apos;s fixed.
                                </FormControl.Helper>
                            </FormControl.Root>
                        ) : (
                            !temperatureUnsupported && (
                                <NumberField
                                    name="temperature"
                                    label="Temperature"
                                    placeholder="Default"
                                    helper="0 = deterministic, 2 = creative"
                                />
                            )
                        )}
                        <NumberField
                            name="maxOutputTokens"
                            label="Max output tokens"
                            placeholder="Default"
                            helper="Empty uses model default"
                        />
                    </div>

                    {temperatureUnsupported && (
                        <p className="text-text-tertiary text-xs text-pretty">
                            This model doesn&apos;t accept a temperature, so the
                            field is hidden rather than ignored. Some providers
                            reject the request outright (Claude 4.7+, OpenAI
                            GPT-5 / o-series); others fix the value and discard
                            whatever is sent (Kimi k2.6, k2.7-code). Steer it
                            with the thinking level above instead.
                        </p>
                    )}

                    <Separator className="bg-card-lv2" />

                    {/* ── Limits ────────────────────────────── */}
                    <div className="grid grid-cols-2 gap-4">
                        <NumberField
                            name="maxInputTokens"
                            label="Max input tokens"
                            placeholder="No limit"
                            helper="Context window cap"
                        />
                        <NumberField
                            name="maxConcurrentRequests"
                            label="Max concurrent requests"
                            placeholder="No limit"
                            helper="For rate-limited providers"
                        />
                    </div>

                    {AdvancedFields && <AdvancedFields />}
                </div>
            </CollapsibleContent>
        </Collapsible>
    );
};
