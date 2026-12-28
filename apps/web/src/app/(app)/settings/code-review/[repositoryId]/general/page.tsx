"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import { Page } from "@components/ui/page";
import { toast } from "@components/ui/toaster/use-toast";
import { createOrUpdateParameter } from "@services/parameters/fetch";
import { useOptionalParameterQuery } from "@services/parameters/hooks";
import {
    KodyLearningStatus,
    ParametersConfigKey,
    type CentralizedConfigValue,
} from "@services/parameters/types";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { Settings2Icon } from "lucide-react";
import { FormProvider, useFormContext, useFormState } from "react-hook-form";
import { usePlatformConfig } from "src/app/(app)/settings/_components/context";
import { AsyncBoundary } from "src/core/components/async-boundary";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { unformatConfig } from "src/core/utils/helpers";

import { CentralizedConfigReadOnlyAlert } from "../../_components/centralized-config-readonly-alert";
import GeneratingConfig from "../../_components/generating-config";
import { useCodeReviewSettingsMutation } from "../../_hooks/use-code-review-settings-mutation";
import { FormattedConfigLevel, type CodeReviewFormType } from "../../_types";
import { getCentralizedPrToastPayload } from "../../_utils/centralized-pr-feedback";
import { reviewSettingsSaveErrorMessage } from "../../_utils/settings-save-conflict";
import {
    useCodeReviewRouteParams,
    useCurrentConfigLevel,
} from "../../../_hooks";
import { AutomatedReviewActive } from "./_components/automated-review-active";
import { BaseBranches } from "./_components/base-branches";
import { CentralizedConfigModal } from "./_components/centralized-config-modal";
import { EnableCommittableSuggestions } from "./_components/enable-committable-suggestions";
import { IgnorePaths } from "./_components/ignore-paths";
import { IgnoredTitleKeywords } from "./_components/ignored-title-keywords";
import { IsRequestChangesActive } from "./_components/is-request-changes-active";
import { KodusConfigFileOverridesWebPreferences } from "./_components/kodus-config-file-overrides-web-preferences";
import { LanguageSelector } from "./_components/language-selector";
import { ReviewRoutingSummary } from "./_components/review-routing-summary";
import { RunOnDraft } from "./_components/run-on-draft";
import { ShowStatusFeedback } from "./_components/show-status-feedback";

export default function General() {
    const platformConfig = usePlatformConfig();
    const form = useFormContext<CodeReviewFormType>();
    const { teamId } = useSelectedTeamId();
    const { repositoryId, directoryId } = useCodeReviewRouteParams();
    const currentLevel = useCurrentConfigLevel();
    const [isCentralizedModalOpen, setIsCentralizedModalOpen] = useState(false);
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

    const centralizedConfig = useOptionalParameterQuery<CentralizedConfigValue>(
        ParametersConfigKey.CENTRALIZED_CONFIG,
        teamId,
        {
            uuid: "",
            configKey: ParametersConfigKey.CENTRALIZED_CONFIG,
            configValue: {
                enabled: false,
                repository: {
                    id: "",
                    name: "",
                },
            },
        },
    );

    const isGlobalGeneralView =
        repositoryId === "global" &&
        currentLevel === FormattedConfigLevel.GLOBAL;

    const handleSubmit = form.handleSubmit(async (formData) => {
        const { language, ...config } = formData;

        // Remove reviewCadence when automation is disabled
        if (!formData.automatedReviewActive) delete config.reviewCadence;

        const unformattedConfig = unformatConfig(config);

        try {
            const saveResult = await saveSettings(formData, {
                prepare: async () => {
                    // The language is the workspace's: it is shown and
                    // saved on the global settings only.
                    if (repositoryId === "global") {
                        const languageResult = await createOrUpdateParameter(
                            ParametersConfigKey.LANGUAGE_CONFIG,
                            language,
                            teamId,
                        );

                        if (languageResult.error) {
                            throw new Error(
                                `Failed to save settings: ${languageResult.error}`,
                            );
                        }
                    }

                    return {
                        savedFormData: { ...config, language },
                        codeReviewConfig: unformattedConfig,
                    };
                },
            });

            if (saveResult.centralizedPr) {
                toast(
                    getCentralizedPrToastPayload(
                        saveResult.centralizedPr,
                        "Change proposed through centralized pull request.",
                    ),
                );
                return;
            }

            toast({
                description: "Settings saved",
                variant: "success",
            });
        } catch (error) {
            console.error("Error saving settings:", error);

            toast({
                title: "Error",
                description:
                    reviewSettingsSaveErrorMessage(error) ??
                    "An error occurred while saving the settings. Please try again.",
                variant: "danger",
            });
        }
    });

    const {
        isDirty: formIsDirty,
        isValid: formIsValid,
        isSubmitting: formIsSubmitting,
    } = useFormState({ control: form.control });

    if (
        platformConfig.kodyLearningStatus ===
        KodyLearningStatus.GENERATING_CONFIG
    ) {
        return <GeneratingConfig />;
    }

    return (
        <Page.Root className="min-w-0">
            {/* Sticky: this is a long column of toggles and the only way to
                keep a change lives up here. Scrolled away, flipping something
                near the bottom left the reader with no save in reach and
                nothing on screen saying anything was pending. */}
            <Page.Header sticky className="min-w-0 gap-y-2 px-4 sm:px-8">
                <Page.TitleContainer>
                    <Page.Title>General settings</Page.Title>
                    <Page.Description className="hidden sm:block">
                        When Kody reviews, which pull requests and files it
                        skips, and how it reports back on the pull request.
                    </Page.Description>
                </Page.TitleContainer>
                <Page.SaveActions
                    isDirty={formIsDirty}
                    isSaving={formIsSubmitting}
                    canSave={canEdit && formIsValid}
                    onReset={() => form.reset()}
                    onSave={handleSubmit}>
                    {isGlobalGeneralView && (
                        <Button
                            size="sm"
                            leftIcon={<Settings2Icon />}
                            onClick={() => setIsCentralizedModalOpen(true)}
                            variant="helper"
                            className="hidden whitespace-nowrap sm:inline-flex"
                            disabled={!canEdit}>
                            Configure centralized config
                        </Button>
                    )}
                </Page.SaveActions>
            </Page.Header>

            <Page.Content className="min-w-0 gap-5 px-4 sm:px-8">
                <CentralizedConfigReadOnlyAlert />

                {isGlobalGeneralView && (
                    <Button
                        size="sm"
                        leftIcon={<Settings2Icon />}
                        onClick={() => setIsCentralizedModalOpen(true)}
                        variant="helper"
                        className="self-start sm:hidden"
                        disabled={!canEdit}>
                        Configure centralized config
                    </Button>
                )}

                <div className="border-card-lv3/60 bg-card-lv1 divide-card-lv3/60 min-w-0 divide-y overflow-hidden rounded-xl border">
                    <div data-field-name="automatedReviewActive">
                        <AutomatedReviewActive />
                    </div>
                    <div data-field-name="runOnDraft">
                        <RunOnDraft />
                    </div>
                </div>

                <div
                    data-field-name="reviewMode"
                    className="border-card-lv3/60 bg-card-lv1 min-w-0 overflow-hidden rounded-xl border">
                    <ReviewRoutingSummary />
                </div>

                {currentLevel !== FormattedConfigLevel.GLOBAL && (
                    <div
                        data-field-name="kodusConfigFileOverridesWebPreferences"
                        className="border-card-lv3/60 bg-card-lv1 min-w-0 rounded-xl border">
                        <KodusConfigFileOverridesWebPreferences />
                    </div>
                )}
                <div className="border-card-lv3/60 bg-card-lv1 divide-card-lv3/60 min-w-0 divide-y overflow-hidden rounded-xl border">
                    <div className="px-5 py-4 sm:px-6">
                        <h2 className="text-text-primary text-base font-semibold">
                            Review feedback
                        </h2>
                        <p className="text-text-secondary mt-1 text-xs leading-5">
                            Choose how Kody responds on a pull request.
                        </p>
                    </div>
                    <AsyncBoundary errorVariant="minimal">
                        <div data-field-name="isRequestChangesActive">
                            <IsRequestChangesActive />
                        </div>
                    </AsyncBoundary>
                    <div data-field-name="showStatusFeedback">
                        <ShowStatusFeedback />
                    </div>
                    <AsyncBoundary errorVariant="minimal">
                        <div data-field-name="enableCommittableSuggestions">
                            <EnableCommittableSuggestions />
                        </div>
                    </AsyncBoundary>
                </div>

                <div className="border-card-lv3/60 bg-card-lv1 divide-card-lv3/60 min-w-0 divide-y overflow-hidden rounded-xl border">
                    <div className="px-5 py-4 sm:px-6">
                        <h2 className="text-text-primary text-base font-semibold">
                            Review scope
                        </h2>
                        <p className="text-text-secondary mt-1 text-xs leading-5">
                            Skip files or pull requests that do not need a
                            review.
                        </p>
                    </div>
                    <div
                        data-field-name="ignorePaths"
                        className="min-w-0 px-5 py-4 sm:px-6">
                        <IgnorePaths />
                    </div>
                    <div
                        data-field-name="ignoredTitleKeywords"
                        className="min-w-0 px-5 py-4 sm:px-6">
                        <IgnoredTitleKeywords />
                    </div>
                    <div
                        data-field-name="baseBranches"
                        className="min-w-0 px-5 py-4 sm:px-6">
                        <BaseBranches />
                    </div>
                </div>
                {repositoryId === "global" && (
                    <div
                        data-field-name="language"
                        className="border-card-lv3/60 bg-card-lv1 min-w-0 rounded-xl border px-5 py-4 sm:px-6">
                        <FormProvider {...form}>
                            <LanguageSelector />
                        </FormProvider>
                    </div>
                )}

                {isGlobalGeneralView && (
                    <CentralizedConfigModal
                        open={isCentralizedModalOpen}
                        onOpenChange={setIsCentralizedModalOpen}
                        teamId={teamId}
                        centralizedConfig={
                            centralizedConfig.data?.configValue ?? {
                                enabled: false,
                                repository: {
                                    id: "",
                                    name: "",
                                },
                            }
                        }
                        onSaved={async () => {
                            await centralizedConfig.refetch();
                        }}
                    />
                )}
            </Page.Content>
        </Page.Root>
    );
}
