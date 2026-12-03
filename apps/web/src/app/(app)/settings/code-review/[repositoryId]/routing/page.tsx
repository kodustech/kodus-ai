"use client";

import { Suspense, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { RuntimeRoutingSection } from "@components/runtime/repository-runtime-settings";
import { Button } from "@components/ui/button";
import { Card, CardContent, CardHeader } from "@components/ui/card";
import { Heading } from "@components/ui/heading";
import { Label } from "@components/ui/label";
import { Link } from "@components/ui/link";
import { Page } from "@components/ui/page";
import { RadioGroup } from "@components/ui/radio-group";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { Spinner } from "@components/ui/spinner";
import { toast } from "@components/ui/toaster/use-toast";
import { getLLMConfigStatus } from "@services/organizationParameters/fetch";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { runtimeKeys } from "@services/runtime/queries";
import { useQueryClient } from "@tanstack/react-query";
import {
    ArrowUpRight,
    ChevronRightIcon,
    LockKeyholeIcon,
} from "lucide-react";
import {
    Controller,
    useFormContext,
    useFormState,
    useWatch,
} from "react-hook-form";
import {
    useCodeReviewModelData,
    useFeatureFlags,
    useInitialTeamId,
} from "src/app/(app)/settings/_components/context";
import { useCodeReviewRouteParams } from "src/app/(app)/settings/_hooks";
import { isReleasedTo } from "src/core/config/feature-flags";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { cn } from "src/core/utils/components";
import { unformatConfig } from "src/core/utils/helpers";
import { PerRepositoryPanel } from "src/features/ee/byok/_components/per-repository-panel";
import { ProviderAvatar } from "src/features/ee/byok/_components/provider-avatar";
import {
    hasRoutingProvider,
    routingHref,
    RoutingSettingsError,
    routingStatusQueryKey,
} from "src/features/ee/byok/_components/routing/routing-state";

import { CentralizedConfigReadOnlyAlert } from "../../_components/centralized-config-readonly-alert";
import { OverrideIndicatorForm } from "../../_components/override";
import { useCodeReviewSettingsMutation } from "../../_hooks/use-code-review-settings-mutation";
import type { CodeReviewFormType } from "../../_types";
import { getCentralizedPrToastPayload } from "../../_utils/centralized-pr-feedback";
import { reviewSettingsSaveErrorMessage } from "../../_utils/settings-save-conflict";
import { BYOKModelSelectorSection } from "../general/_components/byok-model-selector";
import { confirmOffCatalogModelSave } from "../general/_components/confirm-scope-model";
import { OrganizationModels } from "./_components/organization-models";
import { RoutingPrPreview } from "./_components/routing-pr-preview";
import {
    runtimePolicySummary,
    type RuntimePolicy,
    type RuntimePolicyDraft,
} from "./_components/runtime-policy-preview";
import { useOrganizationRouting } from "./_components/use-organization-routing";
import {
    modeLabel,
    useReviewRouting,
    useUltraModeInUse,
    type Mode,
} from "./_components/use-review-routing";

const RUNTIME_POLICY_OPTIONS: readonly {
    value: RuntimePolicy;
    label: string;
}[] = [
    { value: "off", label: "Off" },
    { value: "manual", label: "On request" },
    { value: "risk", label: "When risk is found" },
    { value: "automatic", label: "All eligible PRs" },
];

const FALLBACK_LABELS: Record<"manual" | "off", string> = {
    manual: "On request",
    off: "Off",
};

function resolvedRuntimePolicy(
    mode: RuntimePolicy | undefined,
    enabled: boolean | undefined,
    riskUnavailable: "off" | "manual" | undefined,
): RuntimePolicyDraft {
    const resolvedMode: RuntimePolicy =
        mode ??
        (enabled === false ? "off" : enabled === true ? "manual" : "off");
    return {
        policy: resolvedMode,
        fallback: riskUnavailable ?? "manual",
    };
}

function ProofPolicyControl({
    disabled,
    policy,
}: {
    disabled: boolean;
    policy: RuntimePolicyDraft;
}) {
    const form = useFormContext<CodeReviewFormType>();
    return (
        <div className="flex flex-col gap-4">
            <Controller
                name="runtimePolicy.mode.value"
                control={form.control}
                render={({ field }) => {
                    const isDisabled = disabled || field.disabled;
                    return (
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div
                                role="radiogroup"
                                aria-label="When to run Proof"
                                className="border-card-lv3/60 bg-background/70 inline-flex flex-wrap items-center gap-1 rounded-xl border p-1">
                                {RUNTIME_POLICY_OPTIONS.map((option) => {
                                    const active =
                                        policy.policy === option.value;
                                    const isRisk = option.value === "risk";
                                    return (
                                        <button
                                            key={option.value}
                                            type="button"
                                            role="radio"
                                            aria-checked={active}
                                            disabled={isDisabled}
                                            onClick={() => {
                                                if (isDisabled) return;
                                                field.onChange(option.value);
                                                form.setValue(
                                                    "runtimeEnabled.value",
                                                    option.value !== "off",
                                                    { shouldDirty: true },
                                                );
                                            }}
                                            className={cn(
                                                "relative inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-1 focus-visible:ring-primary-light/50 sm:text-[13px]",
                                                isDisabled
                                                    ? "cursor-not-allowed opacity-50"
                                                    : "cursor-pointer",
                                                active
                                                    ? isRisk
                                                        ? "border-primary-light/40 bg-primary-light/12 text-primary-light shadow-xs"
                                                        : "border-card-lv3 bg-card-lv2 text-text-primary shadow-xs"
                                                    : "text-text-tertiary hover:text-text-secondary border-transparent bg-transparent",
                                            )}>
                                            {option.label}
                                        </button>
                                    );
                                })}
                            </div>
                            <OverrideIndicatorForm
                                fieldName="runtimePolicy.mode"
                                disabled={isDisabled}
                            />
                        </div>
                    );
                }}
            />
            {policy.policy === "risk" && (
                <div className="border-card-lv3/50 bg-background/45 divide-card-lv3/35 divide-y overflow-hidden rounded-xl border text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                        <span className="text-text-secondary">Risk found</span>
                        <span className="text-text-primary inline-flex items-center gap-2 font-medium">
                            <span
                                aria-hidden
                                className="bg-success size-2 rounded-full"
                            />
                            Run automatically
                        </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                        <span className="text-text-secondary">
                            No risk found
                        </span>
                        <span className="text-text-secondary">
                            On request{" "}
                            <code className="border-card-lv3/50 bg-card-lv2 text-text-secondary ml-1 rounded-md border px-1.5 py-0.5 font-mono text-xs">
                                @kody runtime
                            </code>
                        </span>
                    </div>
                    <Controller
                        name="runtimePolicy.riskUnavailable.value"
                        control={form.control}
                        render={({ field }) => {
                            const isDisabled = disabled || field.disabled;
                            return (
                                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <Label
                                            htmlFor="runtime-risk-fallback"
                                            className="text-text-secondary font-normal">
                                            Assessment unavailable or off
                                        </Label>
                                        <OverrideIndicatorForm
                                            fieldName="runtimePolicy.riskUnavailable"
                                            disabled={isDisabled}
                                        />
                                    </div>
                                    <Select
                                        value={policy.fallback}
                                        disabled={isDisabled}
                                        onValueChange={(value) =>
                                            field.onChange(
                                                value as "manual" | "off",
                                            )
                                        }>
                                        <SelectTrigger
                                            id="runtime-risk-fallback"
                                            aria-label="Assessment unavailable or off"
                                            size="sm"
                                            className="min-h-8 w-40 rounded-lg text-xs">
                                            <SelectValue>
                                                {
                                                    FALLBACK_LABELS[
                                                        policy.fallback
                                                    ]
                                                }
                                            </SelectValue>
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="manual">
                                                On request
                                            </SelectItem>
                                            <SelectItem value="off">
                                                Off
                                            </SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                            );
                        }}
                    />
                </div>
            )}
        </div>
    );
}

function scrollToModelAnchor(anchor: string) {
    const element = [
        ...document.querySelectorAll<HTMLElement>("[data-routing-anchor]"),
    ].find((node) => node.dataset.routingAnchor === anchor);
    if (!element) return;
    const details = element.closest("details");
    if (details) details.open = true;
    element.scrollIntoView({ behavior: "smooth", block: "center" });
}

type ModeField =
    | "reviewMode.value"
    | "riskReviewRouting.noRisk.value"
    | "riskReviewRouting.riskFound.value";
function ModeRow({
    label,
    name,
    fallback,
    disabled,
    description,
    modelFor,
    routing,
    linkToModel = false,
}: {
    label: string;
    name: ModeField;
    fallback: Mode;
    disabled: boolean;
    description?: string;
    modelFor?: (mode: Mode) => string;
    /** The page's routing, with the trio being edited on it. */
    routing: ReturnType<typeof useReviewRouting>;
    linkToModel?: boolean;
}) {
    const form = useFormContext<CodeReviewFormType>();
    return (
        <Controller
            name={name}
            control={form.control}
            defaultValue={fallback}
            render={({ field }) => {
                const effective = routing.effectiveMode(
                    field.value ?? fallback,
                );
                const resolvedModel = (modelFor ?? routing.modelFor)(effective);
                const provider = routing.providerFor(effective);
                const ultraHint = effective === "ultra";
                const modelAnchor =
                    effective === "ultra"
                        ? "ultra"
                        : effective === "heavy"
                          ? "task:codeReviewHeavy"
                          : "task:codeReview";
                const modelMeta = (
                    <>
                        {!ultraHint && <ProviderAvatar provider={provider} />}
                        <span className="sr-only">Effective model · </span>
                        <span className="truncate">{resolvedModel}</span>
                    </>
                );
                return (
                    <div
                        role="group"
                        aria-label={label}
                        className="px-5 py-3.5 sm:px-6">
                        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2.5">
                            <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-text-primary text-sm font-medium">
                                        {label}
                                    </span>
                                    <OverrideIndicatorForm
                                        fieldName={name.replace(/\.value$/, "")}
                                        disabled={disabled || field.disabled}
                                    />
                                </div>
                                {description && (
                                    <p className="text-text-tertiary mt-0.5 text-xs leading-5">
                                        {description}
                                    </p>
                                )}
                            </div>
                            <div className="flex w-full flex-wrap items-center gap-4 sm:w-auto sm:flex-nowrap">
                                <Select
                                    value={field.value ?? fallback}
                                    onValueChange={field.onChange}
                                    disabled={disabled || field.disabled}>
                                    <SelectTrigger
                                        aria-label={label}
                                        size="sm"
                                        className="min-h-9 w-36 shrink-0 rounded-lg text-[13px] font-medium">
                                        <SelectValue>
                                            {modeLabel(effective)}
                                        </SelectValue>
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="balanced">
                                            Balanced
                                        </SelectItem>
                                        <SelectItem
                                            value="heavy"
                                            disabled={!routing.heavyAllowed}>
                                            Heavy
                                            {!routing.heavyAllowed
                                                ? " · Teams/Enterprise"
                                                : ""}
                                        </SelectItem>
                                        {routing.ultraEnabled && (
                                            <SelectItem
                                                value="ultra"
                                                disabled={
                                                    !routing.ultraAllowed ||
                                                    !routing.ultraSet
                                                }>
                                                Ultra
                                                {!routing.ultraAllowed
                                                    ? " · Teams/Enterprise"
                                                    : !routing.ultraSet
                                                      ? " · set up 3 models"
                                                      : ""}
                                            </SelectItem>
                                        )}
                                    </SelectContent>
                                </Select>
                                {linkToModel ? (
                                    <button
                                        type="button"
                                        title={`Change ${modeLabel(effective)} model under Models`}
                                        onClick={() =>
                                            scrollToModelAnchor(modelAnchor)
                                        }
                                        className="text-text-tertiary hover:text-text-secondary inline-flex min-w-0 cursor-pointer items-center gap-2 rounded-md py-1 text-xs transition-colors sm:w-44">
                                        {modelMeta}
                                    </button>
                                ) : (
                                    <div
                                        title={resolvedModel}
                                        className="text-text-tertiary inline-flex min-w-0 items-center gap-2 py-1 text-xs sm:w-44">
                                        {modelMeta}
                                    </div>
                                )}
                            </div>
                        </div>
                        {(field.value ?? fallback) === "heavy" &&
                            !routing.heavyAllowed && (
                                <p className="text-text-secondary mt-2 text-xs">
                                    Heavy requires Teams or Enterprise. Reviews
                                    use Balanced.
                                </p>
                            )}
                        {(field.value ?? fallback) === "ultra" &&
                            (!routing.ultraEnabled ||
                                !routing.ultraAllowed ||
                                !routing.ultraSet) && (
                                <p className="text-warning mt-2 text-xs">
                                    {!routing.ultraEnabled
                                        ? "Ultra review is not available for this organization yet."
                                        : !routing.ultraAllowed
                                          ? "Ultra requires Teams or Enterprise, or a trial with three of your own models."
                                          : "Ultra needs three different models under Models."}{" "}
                                    Reviews in this mode do not run until then.
                                </p>
                            )}
                    </div>
                );
            }}
        />
    );
}

function RoutingSettings() {
    const { repositoryId, directoryId } = useCodeReviewRouteParams();
    const { teamId: selectedTeamId } = useSelectedTeamId();
    const initialTeamId = useInitialTeamId();
    const teamId = selectedTeamId ?? initialTeamId;
    const router = useRouter();
    const queryClient = useQueryClient();
    const [saving, setSaving] = useState(false);
    const form = useFormContext<CodeReviewFormType>();
    const [
        scopePin,
        legacyPin,
        watchedRuntimeMode,
        watchedRuntimeEnabled,
        watchedRuntimeFallback,
    ] = useWatch({
        control: form.control,
        name: [
            "byokModelId.value",
            "byokModel.value",
            "runtimePolicy.mode.value",
            "runtimeEnabled.value",
            "runtimePolicy.riskUnavailable.value",
        ],
    });
    const currentRuntimePolicy = resolvedRuntimePolicy(
        watchedRuntimeMode as RuntimePolicy | undefined,
        watchedRuntimeEnabled as boolean | undefined,
        watchedRuntimeFallback as "off" | "manual" | undefined,
    );
    const { dirtyFields, isSubmitting, isValid } = useFormState({
        control: form.control,
    });
    const canEdit = usePermission(
        Action.Update,
        ResourceType.CodeReviewSettings,
        repositoryId,
    );
    const {
        llmConfigStatus,
        hasConnectedProvider,
        isCheckingProvider,
        providerStatusError,
    } = useCodeReviewModelData();
    const canCreateModels = usePermission(
        Action.Create,
        ResourceType.OrganizationSettings,
    );
    const canReadModels = usePermission(
        Action.Read,
        ResourceType.OrganizationSettings,
    );
    const canEditModels = canCreateModels && canReadModels;
    const globalScope = repositoryId === "global" && !directoryId;
    // Runtime routing is owned by a repository. Folders use the same policy.
    const runtimeReleased = isReleasedTo("kodyRuntime", useFeatureFlags());
    const canReadRuntime = usePermission(
        Action.Read,
        ResourceType.CodeReviewSettings,
        repositoryId,
    );
    const showRuntime = runtimeReleased && canReadRuntime && !directoryId;
    const ultraInUse = useUltraModeInUse();
    const organization = useOrganizationRouting({
        ultraInUse,
        teamId,
        enabled: globalScope && canReadModels && hasConnectedProvider,
        canEdit:
            canEditModels &&
            hasConnectedProvider &&
            !isCheckingProvider &&
            !providerStatusError,
        status: llmConfigStatus,
    });
    const routing = useReviewRouting(
        organization.dirty ? organization.routing : undefined,
    );
    useEffect(() => {
        const scrollToAnchor = () => {
            let anchor: string;
            try {
                anchor = decodeURIComponent(window.location.hash.slice(1));
            } catch {
                return;
            }
            if (!/^(default|fallback|ultra|task:[a-zA-Z]+)$/.test(anchor))
                return;
            const element = [
                ...document.querySelectorAll<HTMLElement>(
                    "[data-routing-anchor]",
                ),
            ].find((node) => node.dataset.routingAnchor === anchor);
            const details = element?.closest("details");
            if (details) details.open = true;
            element?.scrollIntoView({ block: "center" });
        };
        scrollToAnchor();
        window.addEventListener("hashchange", scrollToAnchor);
        return () => window.removeEventListener("hashchange", scrollToAnchor);
    }, [organization.ready]);
    const reviewRoutingDirty = !!(
        dirtyFields.reviewMode ||
        dirtyFields.riskReviewRouting ||
        dirtyFields.byokModelId ||
        dirtyFields.byokModel
    );
    const runtimeDirty = !!(
        dirtyFields.runtimeEnabled || dirtyFields.runtimePolicy
    );
    const reviewDirty = reviewRoutingDirty || runtimeDirty;
    const runtimeOnlyChange =
        runtimeDirty && !reviewRoutingDirty && !organization.dirty;
    const anyDirty = reviewDirty || organization.dirty;
    const reset = () => {
        form.resetField("reviewMode");
        form.resetField("runtimeEnabled.value");
        form.resetField("runtimePolicy");
        form.resetField("riskReviewRouting");
        form.resetField("byokModelId");
        form.resetField("byokModel");
        organization.reset();
    };
    const refreshStatus = () =>
        queryClient.fetchQuery({
            queryKey: routingStatusQueryKey(teamId),
            queryFn: getLLMConfigStatus,
            staleTime: 0,
        });
    const { saveSettings } = useCodeReviewSettingsMutation({
        teamId,
        repositoryId,
        directoryId,
        form,
    });
    const riskHref = `/settings/code-review/${encodeURIComponent(repositoryId)}/risk${directoryId ? `?directoryId=${encodeURIComponent(directoryId)}` : ""}`;
    const save = async (data: CodeReviewFormType) => {
        let modelsSaved = false;
        let checkingSavedModels = false;
        let providerDisconnected = false;
        let reviewSavedFirst = false;
        setSaving(true);
        const saveReview = async () => {
            if (!reviewDirty) return;
            const result = await saveSettings(data, {
                prepare: (current) => {
                    const config = unformatConfig(current);
                    return {
                        savedFormData: current,
                        codeReviewConfig: {
                            ...(reviewRoutingDirty && {
                                reviewMode: config.reviewMode ?? "balanced",
                                riskReviewRouting: config.riskReviewRouting,
                                ...(dirtyFields.byokModelId
                                    ? { byokModelId: config.byokModelId }
                                    : {}),
                            }),
                            ...(runtimeDirty && {
                                runtimeEnabled:
                                    config.runtimePolicy?.mode !== undefined
                                        ? config.runtimePolicy.mode !== "off"
                                        : config.runtimeEnabled,
                                ...(config.runtimePolicy && {
                                    runtimePolicy: config.runtimePolicy,
                                }),
                            }),
                        },
                    };
                },
            });
            if (runtimeDirty && !result.centralizedPr) {
                await queryClient.invalidateQueries({
                    queryKey: runtimeKeys.all,
                });
            }
            return result;
        };
        try {
            if (runtimeOnlyChange) {
                if (!canEdit)
                    throw new RoutingSettingsError(
                        "You cannot edit review settings.",
                    );
                const result = await saveReview();
                toast(
                    result?.centralizedPr
                        ? getCentralizedPrToastPayload(
                              result.centralizedPr,
                              "Routing change proposed.",
                          )
                        : { description: "Settings saved", variant: "success" },
                );
                return;
            }
            const freshStatus = await refreshStatus();
            if (!hasRoutingProvider(freshStatus)) {
                toast({
                    variant: "warning",
                    description:
                        "Connect an AI provider before changing routing.",
                });
                return;
            }
            if (reviewDirty && !canEdit)
                throw new RoutingSettingsError(
                    "You cannot edit review settings.",
                );
            const model = data.byokModelId?.value;
            const models = freshStatus.models;
            if (
                dirtyFields.byokModelId &&
                model &&
                models.length &&
                !models.some(
                    (entry) => entry.modelId === model || entry.model === model,
                )
            ) {
                if (!(await confirmOffCatalogModelSave(model))) return;
            }
            // A trio cleared together with a mode change away from Ultra:
            // the mode goes first, or the stored config would be Ultra with
            // no models if the second save failed (the API refuses it too).
            // Only a mode edit goes first: one of the model override alone
            // would leave the stored mode Ultra and be reported as saved.
            const modeFirst =
                !!(dirtyFields.reviewMode || dirtyFields.riskReviewRouting) &&
                organization.breaksUltraTrio;
            let result = modeFirst ? await saveReview() : undefined;
            if (modeFirst) reviewSavedFirst = true;
            if (modeFirst && result?.centralizedPr) {
                toast(
                    getCentralizedPrToastPayload(
                        result.centralizedPr,
                        "Routing change proposed. Clear the Ultra models once it is merged.",
                    ),
                );
                return;
            }
            modelsSaved = await organization.save(freshStatus);
            if (modelsSaved) {
                checkingSavedModels = true;
                const savedStatus = await refreshStatus();
                checkingSavedModels = false;
                if (!hasRoutingProvider(savedStatus)) {
                    providerDisconnected = true;
                    throw new RoutingSettingsError(
                        "Connect an AI provider before changing routing.",
                    );
                }
            }
            if (!modeFirst) result = await saveReview();
            if (reviewDirty && !result?.centralizedPr) {
                await queryClient.invalidateQueries({
                    queryKey: ["routing-model-overrides", teamId],
                });
            }
            toast(
                result?.centralizedPr
                    ? getCentralizedPrToastPayload(
                          result.centralizedPr,
                          "Routing change proposed.",
                      )
                    : {
                          description: "Settings saved",
                          variant: "success",
                      },
            );
        } catch (error) {
            const reviewError = reviewSettingsSaveErrorMessage(error);
            // The mode went first and is saved; only the models failed.
            if (reviewSavedFirst && !modelsSaved) {
                await queryClient.invalidateQueries({
                    queryKey: ["routing-model-overrides", teamId],
                });
                toast({
                    description: `Review mode saved. Models were not saved: ${
                        error instanceof RoutingSettingsError
                            ? error.message
                            : "try again."
                    }`,
                    variant: "danger",
                });
                return;
            }
            // Saved first, the review settings are not left unsaved here.
            const reviewUnsaved = reviewDirty && !reviewSavedFirst;
            toast({
                description: modelsSaved
                    ? providerDisconnected
                        ? reviewUnsaved
                            ? "Models saved. Connect an AI provider to save review settings."
                            : "Models saved. Connect an AI provider to continue."
                        : checkingSavedModels
                          ? reviewUnsaved
                              ? "Models saved. Could not verify provider status. Review settings are still unsaved."
                              : "Models saved. Refresh provider status to continue."
                          : `Models saved. ${reviewError ?? "Review settings could not be saved. Try again."}`
                    : error instanceof RoutingSettingsError
                      ? error.message
                      : (reviewError ?? "Could not save routing. Try again."),
                variant: "danger",
            });
        } finally {
            if (modelsSaved) router.refresh();
            setSaving(false);
        }
    };
    const submit = () =>
        reviewDirty ? form.handleSubmit(save)() : save(form.getValues());
    const runtimeRouting = showRuntime && (
        <Card
            id="runtime-routing"
            color="lv1"
            role="region"
            aria-labelledby="runtime-routing-heading"
            className="border-card-lv3/60 scroll-mt-32 border">
            <CardHeader className="border-card-lv3/45 border-b px-5 py-4 sm:px-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <Heading variant="h3" id="runtime-routing-heading">
                        Proof
                    </Heading>
                </div>
                <p className="text-text-secondary text-sm">
                    {runtimePolicySummary(currentRuntimePolicy.policy)}
                </p>
            </CardHeader>
            <CardContent className="p-0">
                <div className="px-5 py-4 sm:px-6">
                    <ProofPolicyControl
                        disabled={!canEdit || saving}
                        policy={currentRuntimePolicy}
                    />
                </div>
                {!globalScope && (
                    <details className="group border-card-lv3/45 border-t">
                        <summary className="hover:bg-card-lv2/30 focus-visible:bg-card-lv2/50 focus-visible:ring-primary-light/40 flex cursor-pointer list-none items-center gap-2 px-5 py-3 text-sm outline-none transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-inset sm:px-6 [&::-webkit-details-marker]:hidden">
                            <ChevronRightIcon
                                aria-hidden
                                className="text-text-tertiary size-4 shrink-0 transition-transform group-open:rotate-90"
                            />
                            <span className="text-text-secondary font-medium">
                                Run rules and environments
                            </span>
                        </summary>
                        <div className="bg-background/35 border-card-lv3/35 border-t px-5 py-4 sm:px-6">
                            <RuntimeRoutingSection
                                repositoryId={repositoryId}
                            />
                        </div>
                    </details>
                )}
            </CardContent>
        </Card>
    );

    if (
        (!llmConfigStatus && isCheckingProvider) ||
        (!llmConfigStatus && !providerStatusError)
    ) {
        return (
            <Page.Root>
                <Page.Header>
                    <Page.Title>Routing</Page.Title>
                </Page.Header>
                <Page.Content>
                    <Spinner />
                    {runtimeRouting}
                </Page.Content>
            </Page.Root>
        );
    }
    if (!routing.canConfigure || providerStatusError) {
        return (
            <Page.Root>
                <Page.Header>
                    <Page.TitleContainer>
                        <Page.Title>Routing</Page.Title>
                        <Page.Description>
                            Choose how Kody reviews each PR.
                        </Page.Description>
                    </Page.TitleContainer>
                    {showRuntime && (
                        <Page.SaveActions
                            isDirty={runtimeOnlyChange}
                            isSaving={saving || isSubmitting}
                            canSave={canEdit && isValid}
                            onSave={submit}
                            onReset={reset}
                        />
                    )}
                </Page.Header>
                <Page.Content>
                    <Card color="lv1">
                        <CardHeader className="flex-row items-start gap-3">
                            <LockKeyholeIcon
                                aria-hidden
                                className="text-text-secondary mt-0.5 size-5 shrink-0"
                            />
                            <div className="flex flex-col gap-1">
                                <Heading variant="h3">
                                    {providerStatusError
                                        ? "Could not verify AI providers"
                                        : "Connect an AI provider to use routing"}
                                </Heading>
                                <p className="text-text-secondary text-sm">
                                    {providerStatusError
                                        ? "Retry before changing routing settings."
                                        : "A connected provider is required to configure review modes and models."}
                                </p>
                            </div>
                        </CardHeader>
                        <CardContent>
                            {anyDirty &&
                                (providerStatusError || !canEditModels) && (
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="helper"
                                        className="mb-3"
                                        onClick={reset}>
                                        Discard changes
                                    </Button>
                                )}
                            {providerStatusError ? (
                                <Button
                                    type="button"
                                    size="md"
                                    variant="primary"
                                    onClick={() =>
                                        refreshStatus().catch(() => undefined)
                                    }>
                                    Retry
                                </Button>
                            ) : canEditModels && anyDirty ? (
                                <Button
                                    type="button"
                                    size="md"
                                    variant="primary"
                                    onClick={() => {
                                        reset();
                                        router.push("/byok");
                                    }}>
                                    Discard changes and connect
                                </Button>
                            ) : canEditModels ? (
                                <Link href="/byok" noHoverUnderline>
                                    <Button variant="primary" size="md">
                                        Connect AI provider
                                    </Button>
                                </Link>
                            ) : (
                                <p className="text-text-secondary text-sm">
                                    Ask an organization admin to connect a
                                    provider.
                                </p>
                            )}
                        </CardContent>
                    </Card>
                    {runtimeRouting}
                </Page.Content>
            </Page.Root>
        );
    }
    return (
        <Page.Root>
            <Page.Header sticky>
                <Page.TitleContainer>
                    <Page.Title>Routing</Page.Title>
                    <Page.Description>
                        {showRuntime
                            ? "Choose how Kody reviews and tests each PR."
                            : "Choose how Kody reviews each PR."}
                    </Page.Description>
                </Page.TitleContainer>
                <Page.SaveActions
                    isDirty={anyDirty}
                    isSaving={saving || isSubmitting}
                    canSave={
                        !isCheckingProvider &&
                        !saving &&
                        (!reviewDirty || (canEdit && isValid)) &&
                        (!organization.dirty ||
                            (organization.canEdit &&
                                !organization.validationError))
                    }
                    onSave={submit}
                    onReset={reset}>
                    {showRuntime && (
                        <RoutingPrPreview
                            routing={routing}
                            riskModel={
                                globalScope && organization.ready
                                    ? organization.effectiveModel(
                                          "riskAssessment",
                                      ).label
                                    : routing.riskModel
                            }
                            runtime={currentRuntimePolicy}
                        />
                    )}
                </Page.SaveActions>
            </Page.Header>
            <Page.Content className="gap-7">
                <CentralizedConfigReadOnlyAlert />
                <section className="flex flex-col gap-4">
                    <div className="flex flex-col gap-0.5">
                        <h2 className="text-text-tertiary text-xs font-semibold tracking-wider uppercase">
                            Pull request behavior
                        </h2>
                        <p className="text-text-secondary text-xs">
                            {showRuntime
                                ? "Decides which review depth and Proof checks run when a PR opens."
                                : "Decides which review depth runs when a PR opens."}
                        </p>
                    </div>
                    <Card
                        color="lv1"
                        role="region"
                        aria-label="Review mode"
                        className="border-card-lv3/60 scroll-mt-64 border md:scroll-mt-32">
                        <CardHeader className="border-card-lv3/45 flex-row flex-wrap items-start justify-between gap-4 border-b px-5 py-4 sm:px-6">
                            <div className="flex flex-col gap-0.5">
                                <Heading variant="h3">Review mode</Heading>
                                <p className="text-text-secondary text-sm">
                                    {routing.active
                                        ? "Choose review depth for each risk result."
                                        : "One mode applies to all PRs."}
                                </p>
                            </div>
                            <Link
                                href={riskHref}
                                noHoverUnderline
                                className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors">
                                <span
                                    aria-hidden
                                    className={cn(
                                        "size-2 rounded-full",
                                        routing.active
                                            ? "bg-success"
                                            : "bg-text-tertiary",
                                    )}
                                />
                                Risk assessment:{" "}
                                {routing.active ? "On" : "Off"}
                                <ArrowUpRight className="size-3.5" />
                            </Link>
                        </CardHeader>
                        <CardContent className="p-0">
                            <div className="divide-card-lv3/45 divide-y">
                                {routing.active ? (
                                    <>
                                        <ModeRow
                                            routing={routing}
                                            label="No risk found"
                                            name="riskReviewRouting.noRisk.value"
                                            fallback="balanced"
                                            linkToModel={
                                                globalScope && canReadModels
                                            }
                                            disabled={
                                                !canEdit ||
                                                !!isCheckingProvider ||
                                                saving
                                            }
                                            modelFor={routing.modelFor}
                                        />
                                        <ModeRow
                                            routing={routing}
                                            label="Risk found"
                                            name="riskReviewRouting.riskFound.value"
                                            fallback="heavy"
                                            linkToModel={
                                                globalScope && canReadModels
                                            }
                                            disabled={
                                                !canEdit ||
                                                !!isCheckingProvider ||
                                                saving
                                            }
                                            modelFor={routing.modelFor}
                                        />
                                    </>
                                ) : (
                                    <ModeRow
                                        routing={routing}
                                        label="All PRs"
                                        name="reviewMode.value"
                                        fallback="balanced"
                                        linkToModel={
                                            globalScope && canReadModels
                                        }
                                        disabled={
                                            !canEdit ||
                                            !!isCheckingProvider ||
                                            saving
                                        }
                                        modelFor={routing.modelFor}
                                    />
                                )}
                            </div>
                            {/* A route stored on Ultra with risk assessment off
                                still counts (the API refuses clearing the trio
                                over it), so it shows here and can be changed. */}
                            {!routing.active && routing.ultraRouteSaved && (
                                <div className="border-card-lv3/45 divide-card-lv3/45 divide-y border-t">
                                    <ModeRow
                                        routing={routing}
                                        label="No risk found"
                                        description="Runs when risk assessment is on."
                                        name="riskReviewRouting.noRisk.value"
                                        fallback="balanced"
                                        linkToModel={
                                            globalScope && canReadModels
                                        }
                                        disabled={
                                            !canEdit ||
                                            !!isCheckingProvider ||
                                            saving
                                        }
                                        modelFor={routing.modelFor}
                                    />
                                    <ModeRow
                                        routing={routing}
                                        label="Risk found"
                                        description="Runs when risk assessment is on."
                                        name="riskReviewRouting.riskFound.value"
                                        fallback="heavy"
                                        linkToModel={
                                            globalScope && canReadModels
                                        }
                                        disabled={
                                            !canEdit ||
                                            !!isCheckingProvider ||
                                            saving
                                        }
                                        modelFor={routing.modelFor}
                                    />
                                </div>
                            )}
                            {routing.active && (
                                <div className="border-card-lv3/45 border-t">
                                    <ModeRow
                                        routing={routing}
                                        label="Risk assessment unavailable"
                                        description="Automatic approval stays blocked."
                                        name="reviewMode.value"
                                        fallback="balanced"
                                        linkToModel={
                                            globalScope && canReadModels
                                        }
                                        disabled={
                                            !canEdit ||
                                            !!isCheckingProvider ||
                                            saving
                                        }
                                        modelFor={routing.modelFor}
                                    />
                                </div>
                            )}
                            <details className="group border-card-lv3/45 border-t">
                                <summary className="hover:bg-card-lv2/30 focus-visible:bg-card-lv2/50 focus-visible:ring-primary-light/40 flex cursor-pointer list-none flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm outline-none transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-inset sm:px-6 [&::-webkit-details-marker]:hidden">
                                    <span className="flex items-center gap-2">
                                        <ChevronRightIcon
                                            aria-hidden
                                            className="text-text-tertiary size-4 shrink-0 transition-transform group-open:rotate-90"
                                        />
                                        <span className="text-text-secondary font-medium">
                                            Manual commands
                                        </span>
                                    </span>
                                    <span className="flex items-center gap-1.5 font-mono text-[11px]">
                                        <code className="border-card-lv3/50 bg-card-lv2 text-text-secondary rounded-md border px-1.5 py-0.5">
                                            --balanced
                                        </code>
                                        <code className="border-card-lv3/50 bg-card-lv2 text-text-secondary rounded-md border px-1.5 py-0.5">
                                            --heavy
                                        </code>
                                        {routing.ultraEnabled && (
                                            <code className="border-card-lv3/50 bg-card-lv2 text-text-secondary rounded-md border px-1.5 py-0.5">
                                                --ultra
                                            </code>
                                        )}
                                    </span>
                                </summary>
                                <div className="bg-background/35 border-card-lv3/35 border-t px-5 py-3.5 sm:px-6">
                                    <p className="text-text-secondary text-sm leading-6">
                                        {routing.ultraEnabled ? (
                                            <>
                                                An explicit <code>--heavy</code>
                                                , <code>--balanced</code> or{" "}
                                                <code>--ultra</code> command
                                                takes priority.
                                            </>
                                        ) : (
                                            <>
                                                An explicit <code>--heavy</code>{" "}
                                                or <code>--balanced</code>{" "}
                                                command takes priority.
                                            </>
                                        )}
                                    </p>
                                </div>
                            </details>
                        </CardContent>
                    </Card>
                    {runtimeRouting}
                </section>
                <section className="flex flex-col gap-4">
                    <div className="flex flex-col gap-0.5">
                        <h2 className="text-text-tertiary text-xs font-semibold tracking-wider uppercase">
                            AI models
                        </h2>
                        <p className="text-text-secondary text-xs">
                            {globalScope
                                ? showRuntime
                                    ? "Organization-wide models that power the review modes and Proof above."
                                    : "Organization-wide models that power the review modes above."
                                : "Inherited from Global. Override a single review model for this scope below."}
                        </p>
                    </div>
                {globalScope && canReadModels ? (
                    <OrganizationModels
                        controller={organization}
                        heavyAllowed={routing.heavyAllowed}
                        ultraAllowed={routing.ultraAllowed}
                        canEdit={canEditModels}
                    />
                ) : (
                    <Card
                        color="lv1"
                        role="region"
                        aria-label="Models"
                        className="border-card-lv3/60 border">
                        <CardHeader className="border-card-lv3/45 flex-row flex-wrap items-start justify-between gap-4 border-b px-5 py-4 sm:px-6">
                            <div className="flex flex-col gap-0.5">
                                <Heading variant="h3">Models</Heading>
                                {!globalScope && (
                                    <p className="text-text-secondary text-sm">
                                        Configured at the organization level and
                                        inherited by this repository.
                                    </p>
                                )}
                            </div>
                            {!globalScope && (
                                <Link
                                    href={routingHref()}
                                    noHoverUnderline
                                    className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors">
                                    View organization routing
                                    <ArrowUpRight className="size-3.5" />
                                </Link>
                            )}
                        </CardHeader>
                        <CardContent className="p-0">
                            <dl className="divide-card-lv3/45 divide-y text-sm">
                                {[
                                    {
                                        label: "Default model",
                                        value: routing.defaultModel,
                                        provider: routing.defaultProvider,
                                    },
                                    {
                                        label: "Fallback model",
                                        value: routing.fallbackModel,
                                        provider: routing.fallbackProvider,
                                    },
                                    {
                                        label: "Balanced review",
                                        value: routing.modelFor("balanced"),
                                        provider:
                                            routing.providerFor("balanced"),
                                    },
                                    ...(routing.heavyAllowed
                                        ? [
                                              {
                                                  label: "Heavy review",
                                                  value: routing.modelFor(
                                                      "heavy",
                                                  ),
                                                  provider:
                                                      routing.providerFor(
                                                          "heavy",
                                                      ),
                                              },
                                          ]
                                        : []),
                                    ...(routing.active
                                        ? [
                                              {
                                                  label: "Risk assessment",
                                                  value: routing.riskModel,
                                                  provider:
                                                      routing.riskProvider,
                                              },
                                          ]
                                        : []),
                                ].map((model) => {
                                    const usesRepoOverride =
                                        (model.label === "Balanced review" ||
                                            model.label === "Heavy review") &&
                                        !!(scopePin || legacyPin);
                                    return (
                                        <div
                                            key={model.label}
                                            className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-3 sm:px-6">
                                            <dt className="text-text-secondary">
                                                {model.label}
                                            </dt>
                                            <div className="flex flex-wrap items-center gap-2.5">
                                                {!globalScope && (
                                                    <dd
                                                        className={
                                                            usesRepoOverride
                                                                ? "border-primary-light/35 bg-primary-light/12 text-primary-light rounded-full border px-2 py-0.5 text-[11px] font-medium"
                                                                : "bg-card-lv2/70 text-text-tertiary rounded-full px-2 py-0.5 text-[11px] font-medium"
                                                        }>
                                                        {usesRepoOverride
                                                            ? "Uses the review model override"
                                                            : "Inherited from Global"}
                                                    </dd>
                                                )}
                                                <dd className="border-card-lv3/45 bg-card-lv2/60 text-text-primary inline-flex min-h-8 items-center gap-2 rounded-lg border px-2.5 text-xs font-medium sm:w-56">
                                                    {model.provider && (
                                                        <ProviderAvatar
                                                            provider={
                                                                model.provider
                                                            }
                                                        />
                                                    )}
                                                    <span className="truncate">
                                                        {model.value}
                                                    </span>
                                                </dd>
                                            </div>
                                        </div>
                                    );
                                })}
                            </dl>
                        </CardContent>
                    </Card>
                )}
                {(!globalScope || scopePin || legacyPin) && (
                    <BYOKModelSelectorSection
                        disabled={!!isCheckingProvider || saving}
                    />
                )}
                {globalScope && canReadModels && organization.ready && (
                    <PerRepositoryPanel
                        teamId={teamId}
                        models={organization.pool.map(
                            ({ id, label, provider }) => ({
                                id,
                                label,
                                provider,
                            }),
                        )}
                    />
                )}
                </section>
            </Page.Content>
        </Page.Root>
    );
}

export default function RoutingPage() {
    return (
        <Suspense fallback={<Spinner />}>
            <RoutingSettings />
        </Suspense>
    );
}
