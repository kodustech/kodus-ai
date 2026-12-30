"use client";

import { useEffect, useRef } from "react";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import { Checkbox } from "@components/ui/checkbox";
import { Input } from "@components/ui/input";
import { Link } from "@components/ui/link";
import { Page } from "@components/ui/page";
import { toast } from "@components/ui/toaster/use-toast";
import { KodyLearningStatus } from "@services/parameters/types";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { hashKey } from "@tanstack/react-query";
import { ArrowRightIcon, LockIcon } from "lucide-react";
import {
    Controller,
    useFormContext,
    useFormState,
    useWatch,
} from "react-hook-form";
import {
    useFeatureFlags,
    usePlatformConfig,
} from "src/app/(app)/settings/_components/context";
import { OverrideIndicatorForm } from "src/app/(app)/settings/code-review/_components/override";
import { AsyncBoundary } from "src/core/components/async-boundary";
import { useCanFollowGateLink } from "src/core/components/system/gate-cta-link";
import { planCtaTarget } from "src/core/components/system/plan-cta-target";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { isTeamsOrEnterprisePlan } from "src/features/ee/byok/_utils";
import { useSubscriptionContext } from "src/features/ee/subscription/_providers/subscription-context";

import { CentralizedConfigReadOnlyAlert } from "../../_components/centralized-config-readonly-alert";
import GeneratingConfig from "../../_components/generating-config";
import { useCodeReviewSettingsMutation } from "../../_hooks/use-code-review-settings-mutation";
import type { CodeReviewFormType } from "../../_types";
import { getCentralizedPrToastPayload } from "../../_utils/centralized-pr-feedback";
import { reviewSettingsSaveErrorMessage } from "../../_utils/settings-save-conflict";
import { useHasGithubConnection } from "../../../_components/use-code-management-platform";
import { useCodeReviewRouteParams } from "../../../_hooks";
import { ApprovalPolicySettings } from "../general/_components/approval-policy";
import { PullRequestApprovalActive } from "../general/_components/pull-request-approval-active";
import { FindingDismissalSettings } from "./_components/finding-dismissal";

const labelNamePattern = /^\S(?:[^\r\n]*\S)?$/;

function ReadyLabelSettings({ canEdit }: { canEdit: boolean }) {
    const github = useHasGithubConnection();
    const { control, resetField, getValues } =
        useFormContext<CodeReviewFormType>();
    const enabled = useWatch({
        control,
        name: "humanReviewLabelEnabled.value",
    });
    useEffect(() => {
        const name = getValues("humanReviewLabelName.value");
        if (
            !enabled &&
            typeof name === "string" &&
            (!labelNamePattern.test(name) || name.length > 50)
        ) {
            resetField("humanReviewLabelName.value");
        }
    }, [enabled, getValues, resetField]);
    return (
        <section className="border-card-lv3/60 bg-card-lv1 space-y-3 rounded-xl border px-5 py-4">
            <h2 className="text-text-primary text-base font-semibold">
                Ready for human review
            </h2>
            <p className="text-text-secondary text-sm">
                When Kody finishes a clean review that needs human approval, it
                can add a label to the GitHub pull request.
            </p>
            <Controller
                control={control}
                name="humanReviewLabelEnabled.value"
                render={({ field }) => (
                    <label
                        htmlFor="human-review-label-enabled"
                        className="flex items-center gap-2 text-sm">
                        <Checkbox
                            id="human-review-label-enabled"
                            checked={field.value ?? false}
                            disabled={!github || !canEdit || field.disabled}
                            onCheckedChange={(value) =>
                                field.onChange(value === true)
                            }
                        />
                        Add a GitHub label
                    </label>
                )}
            />
            <OverrideIndicatorForm
                fieldName="humanReviewLabelEnabled"
                disabled={!canEdit || !github}
            />
            {enabled && (
                <Controller
                    control={control}
                    name="humanReviewLabelName.value"
                    rules={{
                        required: true,
                        maxLength: 50,
                        pattern: labelNamePattern,
                    }}
                    defaultValue="kody-ready-for-human-review"
                    render={({ field }) => (
                        <label className="flex flex-col gap-1 text-sm">
                            Label name
                            <Input
                                size="md"
                                {...field}
                                value={
                                    field.value ?? "kody-ready-for-human-review"
                                }
                                maxLength={50}
                                disabled={!github || !canEdit || field.disabled}
                            />
                            {field.value != null &&
                                (!labelNamePattern.test(field.value) ||
                                    field.value.length > 50) && (
                                    <span role="alert">
                                        Use 1–50 characters on one line, without
                                        leading or trailing spaces.
                                    </span>
                                )}
                        </label>
                    )}
                />
            )}
            <OverrideIndicatorForm
                fieldName="humanReviewLabelName"
                disabled={!canEdit || !github}
            />
        </section>
    );
}

export default function Approval() {
    const form = useFormContext<CodeReviewFormType>();
    const platformConfig = usePlatformConfig();
    const { license } = useSubscriptionContext();
    const conditionalApprovalBetaEnabled =
        useFeatureFlags().conditionalPrApproval === true;
    const conditionalApprovalPlanAllowed = isTeamsOrEnterprisePlan(license);
    const conditionalApprovalEnabled =
        conditionalApprovalBetaEnabled && conditionalApprovalPlanAllowed;
    const planCta = planCtaTarget();
    const canOpenPlanCta = useCanFollowGateLink(planCta.href);
    const approvalPolicyValues = useWatch({
        control: form.control,
        name: [
            "approvalLabels.value",
            "approvalAuthors.value",
            "approvalSensitivePaths.value",
            "approvalRiskActive.value",
        ],
    });
    const hasApprovalPolicy = approvalPolicyValues.some((value) =>
        Array.isArray(value) ? value.length > 0 : value === true,
    );
    const { teamId } = useSelectedTeamId();
    const { repositoryId, directoryId } = useCodeReviewRouteParams();
    const { saveSettings } = useCodeReviewSettingsMutation({
        teamId,
        repositoryId,
        directoryId,
        form,
    });

    const canEdit = usePermission(
        Action.Update,
        ResourceType.CodeReviewSettings,
        repositoryId,
    );

    const scopeRevision = useRef(0);
    useEffect(
        () => () => {
            scopeRevision.current++;
        },
        [teamId, repositoryId, directoryId],
    );
    const submit = form.handleSubmit(async (data) => {
        const revision = scopeRevision.current;
        const snapshot = hashKey([form.getValues()]);
        const stillCurrent = () =>
            revision === scopeRevision.current &&
            snapshot === hashKey([form.getValues()]);
        let applied = false;
        try {
            const result = await saveSettings(data, {
                canApplySavedValues: () => (applied = stillCurrent()),
            });
            if (!applied || revision !== scopeRevision.current) return;
            toast(
                result?.centralizedPr
                    ? getCentralizedPrToastPayload(
                          result.centralizedPr,
                          "Change proposed through centralized pull request.",
                      )
                    : { description: "Settings saved", variant: "success" },
            );
        } catch (error) {
            if (!stillCurrent()) return;
            toast({
                description:
                    reviewSettingsSaveErrorMessage(error) ??
                    "Could not save approval settings.",
                variant: "danger",
            });
        }
    });
    const { isDirty, isSubmitting, isValid } = useFormState({
        control: form.control,
    });
    if (
        platformConfig.kodyLearningStatus ===
        KodyLearningStatus.GENERATING_CONFIG
    )
        return <GeneratingConfig />;
    return (
        <Page.Root>
            <Page.Header sticky>
                <Page.TitleContainer>
                    <Page.Title>Approval</Page.Title>
                </Page.TitleContainer>
                <Page.SaveActions
                    isDirty={isDirty}
                    isSaving={isSubmitting}
                    canSave={canEdit && isValid}
                    onReset={() => form.reset()}
                    onSave={submit}
                />
            </Page.Header>
            <Page.Content>
                <CentralizedConfigReadOnlyAlert />
                <div
                    data-field-name="pullRequestApprovalActive"
                    className="border-card-lv3/60 bg-card-lv1 overflow-hidden rounded-xl border">
                    <PullRequestApprovalActive
                        conditionalApprovalEnabled={conditionalApprovalEnabled}
                    />
                    {conditionalApprovalEnabled ? (
                        <AsyncBoundary errorVariant="minimal">
                            <ApprovalPolicySettings />
                        </AsyncBoundary>
                    ) : (
                        <div className="border-card-lv3/60 border-t px-5 py-5 sm:px-6">
                            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                                <div className="flex min-w-0 items-start gap-3">
                                    <div className="bg-card-lv2 text-text-secondary flex size-9 shrink-0 items-center justify-center rounded-lg">
                                        <LockIcon
                                            aria-hidden
                                            className="size-4"
                                        />
                                    </div>
                                    <div className="min-w-0">
                                        <div className="text-text-primary flex items-center gap-2 text-sm font-semibold">
                                            Approval policies{" "}
                                            <Badge>Beta</Badge>
                                        </div>
                                        <p className="text-text-secondary mt-1 max-w-2xl text-sm leading-5">
                                            {conditionalApprovalPlanAllowed
                                                ? "Approval policies are not available for this workspace."
                                                : "Add approval policies on Teams or Enterprise."}
                                        </p>
                                    </div>
                                </div>
                                {!conditionalApprovalPlanAllowed &&
                                    (canOpenPlanCta ? (
                                        <Link
                                            href={planCta.href}
                                            className="shrink-0 self-start sm:self-center">
                                            <Button
                                                decorative
                                                size="sm"
                                                variant="primary"
                                                rightIcon={<ArrowRightIcon />}>
                                                {planCta.label}
                                            </Button>
                                        </Link>
                                    ) : (
                                        <p className="text-text-secondary shrink-0 text-xs leading-5 sm:max-w-44">
                                            Ask an organization admin to upgrade
                                            the plan.
                                        </p>
                                    ))}
                            </div>
                            {hasApprovalPolicy && (
                                <div className="border-card-lv3/60 mt-5 border-t pt-4">
                                    <p className="text-text-primary text-sm font-medium">
                                        Saved conditions are holding automatic
                                        approval.
                                    </p>
                                    <p className="text-text-secondary mt-1 text-xs leading-5">
                                        Clear them to use automatic approval
                                        without conditions.
                                    </p>
                                    <Button
                                        size="sm"
                                        variant="helper"
                                        className="mt-2"
                                        disabled={!canEdit}
                                        onClick={() => {
                                            form.setValue(
                                                "approvalLabels.value",
                                                [],
                                                { shouldDirty: true },
                                            );
                                            form.setValue(
                                                "approvalAuthors.value",
                                                [],
                                                { shouldDirty: true },
                                            );
                                            form.setValue(
                                                "approvalSensitivePaths.value",
                                                [],
                                                { shouldDirty: true },
                                            );
                                            form.setValue(
                                                "approvalRiskActive.value",
                                                false,
                                                { shouldDirty: true },
                                            );
                                            form.setValue(
                                                "approvalRiskInstructions.value",
                                                "",
                                                { shouldDirty: true },
                                            );
                                        }}>
                                        Clear saved conditions
                                    </Button>
                                </div>
                            )}
                        </div>
                    )}
                </div>
                <AsyncBoundary errorVariant="minimal">
                    <ReadyLabelSettings canEdit={canEdit} />
                </AsyncBoundary>
                {/* The list judges a whole PR's threads: never per directory. */}
                {!directoryId && (
                    <AsyncBoundary errorVariant="minimal">
                        <FindingDismissalSettings canEdit={canEdit} />
                    </AsyncBoundary>
                )}
            </Page.Content>
        </Page.Root>
    );
}
