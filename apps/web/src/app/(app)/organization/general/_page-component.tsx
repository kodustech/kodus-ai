"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@components/ui/button";
import { FormControl } from "@components/ui/form-control";
import { Input } from "@components/ui/input";
import { Page } from "@components/ui/page";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { Switch } from "@components/ui/switch";
import { toast } from "@components/ui/toaster/use-toast";
import { zodResolver } from "@hookform/resolvers/zod";
import { useAsyncAction } from "@hooks/use-async-action";
import {
    normalizeOrganizationName,
    ORGANIZATION_NAME_MAX_LENGTH,
    ORGANIZATION_NAME_MESSAGES,
    organizationNameProblem,
} from "@libs/organization/domain/organization/organization-name";
import { createOrUpdateOrganizationParameter } from "@services/organizationParameters/fetch";
import type { FixedEgressIp } from "@services/organizationParameters/fixedEgressIp";
import { updateOrganizationName } from "@services/organizations/update-name";
import {
    OrganizationParametersAutoJoinConfig,
    OrganizationParametersConfigKey,
    OrganizationParametersReviewCommandModesConfig,
    Timezone,
} from "@services/parameters/types";
import { Controller, useForm, useWatch } from "react-hook-form";
import { useFeatureFlags } from "src/app/(app)/settings/_components/context";
import { apiErrorMessage } from "src/core/utils/api-error";
import { publicDomainsSet } from "src/core/utils/email";
import { revalidateServerSidePath } from "src/core/utils/revalidate-server-side";
import { resendConfirmEmail } from "src/lib/auth/fetchers";
import { z } from "zod";

import { FixedEgressIpCard } from "./_components/fixed-egress-ip-card";
import { SettingsGroup, SettingsRow } from "./_components/settings-group";

const timezoneOptions = [
    { value: Timezone.NEW_YORK, title: "New York" },
    { value: Timezone.SAO_PAULO, title: "São Paulo" },
] satisfies Array<{ value: Timezone; title: string }>;

/**
 * `storedName` is undefined when it could not be read. Only a changed name is
 * checked: setup accepts names this rule refuses, and one already stored
 * must not block saving the other settings.
 */
const createSettingsSchema = (userDomain: string, storedName?: string) =>
    z
        .object({
            name: z.string(),
            timezone: z.nativeEnum(Timezone),
            autoJoinConfig: z.object({
                enabled: z.boolean(),
                domains: z.array(z.string()),
            }),
            reviewCommandModes: z.object({
                heavyBlocked: z.boolean(),
                ultraBlocked: z.boolean(),
            }),
        })
        .superRefine((data, ctx) => {
            const nameProblem =
                storedName !== undefined &&
                normalizeOrganizationName(data.name) !== storedName
                    ? organizationNameProblem(data.name)
                    : null;
            if (nameProblem) {
                ctx.addIssue({
                    code: "custom",
                    message: ORGANIZATION_NAME_MESSAGES[nameProblem],
                    path: ["name"],
                });
            }

            if (data.autoJoinConfig.enabled) {
                const { domains } = data.autoJoinConfig;
                const validDomains = domains.filter((d) => d);

                if (validDomains.length === 0) {
                    ctx.addIssue({
                        code: "custom",
                        message: "At least one domain is required.",
                        path: ["autoJoinConfig", "domains"],
                    });
                    return;
                }

                const lowercaseDomains = validDomains.map((d) =>
                    d.toLowerCase(),
                );
                const isPublicDomain = lowercaseDomains.some((d) =>
                    publicDomainsSet.has(d),
                );

                if (isPublicDomain) {
                    ctx.addIssue({
                        code: "custom",
                        message: "Public domains are not allowed.",
                        path: ["autoJoinConfig", "domains"],
                    });
                }

                if (validDomains.some((domain) => domain !== userDomain)) {
                    ctx.addIssue({
                        code: "custom",
                        message: "You can only add your own domain.",
                        path: ["autoJoinConfig", "domains"],
                    });
                }
            }
        });

type SettingsFormData = z.infer<ReturnType<typeof createSettingsSchema>>;

export const GeneralOrganizationSettingsPage = (props: {
    email: string;
    emailVerified?: boolean;
    emailVerificationRequired?: boolean;
    /** Undefined when it could not be read: shown unknown, never saved. */
    organizationName?: string;
    timezone: Timezone;
    autoJoinConfig: OrganizationParametersAutoJoinConfig;
    /** Undefined when they could not be read: shown unknown, never saved. */
    reviewCommandModes?: Required<OrganizationParametersReviewCommandModesConfig>;
    /** Saved on its own by its card, outside this form. */
    fixedEgressIp: FixedEgressIp;
    fixedEgressIpLoadFailed?: boolean;
}) => {
    const router = useRouter();
    const ultraEnabled = useFeatureFlags().ultraReview === true;
    const emailParts = props.email.trim().split("@");
    const userDomain = emailParts.length === 2 ? emailParts[1] : "";
    const needsEmailVerification =
        props.emailVerified === false &&
        props.emailVerificationRequired !== false;
    const [isSendingVerification, setIsSendingVerification] = useState(false);

    const handleSendVerificationEmail = async () => {
        if (!props.email) return;
        setIsSendingVerification(true);
        try {
            const { emailDeliveryConfigured } = await resendConfirmEmail(
                props.email,
            );
            if (!emailDeliveryConfigured) {
                toast({
                    title: "Email not configured",
                    description:
                        "Email is not set up on this instance, so no verification link was sent.",
                    variant: "info",
                });
                return;
            }
            toast({
                title: "Verification email sent",
                description:
                    "Check your inbox and open the link to verify your email address.",
                variant: "success",
            });
        } catch (error: unknown) {
            toast({
                title: "Error",
                description:
                    apiErrorMessage(error) ??
                    "Could not send verification email. Please try again.",
                variant: "danger",
            });
        } finally {
            setIsSendingVerification(false);
        }
    };

    const form = useForm<SettingsFormData>({
        mode: "onChange",
        resolver: zodResolver(
            createSettingsSchema(userDomain, props.organizationName),
        ),
        defaultValues: {
            name: props.organizationName ?? "",
            timezone: props.timezone,
            autoJoinConfig: props.autoJoinConfig,
            reviewCommandModes: props.reviewCommandModes ?? {
                heavyBlocked: false,
                ultraBlocked: false,
            },
        },
    });

    const {
        control,
        handleSubmit,
        formState: { errors, isDirty, isValid },
    } = form;

    const autoJoinEnabled = useWatch({
        control,
        name: "autoJoinConfig.enabled",
    });

    const [saveSettings, { loading: isLoadingSubmitButton }] = useAsyncAction(
        async (data: SettingsFormData) => {
            try {
                const promises: Promise<any>[] = [];
                const name = normalizeOrganizationName(data.name);
                const nameChanged =
                    props.organizationName !== undefined &&
                    name !== props.organizationName;

                let nameSaved = false;
                if (nameChanged) {
                    promises.push(
                        updateOrganizationName(name).then(() => {
                            nameSaved = true;
                        }),
                    );
                }

                if (data.timezone !== props.timezone) {
                    promises.push(
                        createOrUpdateOrganizationParameter(
                            OrganizationParametersConfigKey.TIMEZONE_CONFIG,
                            data.timezone,
                        ),
                    );
                }

                if (
                    JSON.stringify(data.autoJoinConfig) !==
                    JSON.stringify(props.autoJoinConfig)
                ) {
                    promises.push(
                        createOrUpdateOrganizationParameter(
                            OrganizationParametersConfigKey.AUTO_JOIN_CONFIG,
                            data.autoJoinConfig,
                        ),
                    );
                }

                if (
                    props.reviewCommandModes &&
                    (data.reviewCommandModes.heavyBlocked !==
                        props.reviewCommandModes.heavyBlocked ||
                        data.reviewCommandModes.ultraBlocked !==
                            props.reviewCommandModes.ultraBlocked)
                ) {
                    promises.push(
                        createOrUpdateOrganizationParameter(
                            OrganizationParametersConfigKey.REVIEW_COMMAND_MODES_CONFIG,
                            data.reviewCommandModes,
                        ),
                    );
                }

                if (promises.length === 0) return;

                const results = await Promise.allSettled(promises);
                const failed = results.find(
                    (result): result is PromiseRejectedResult =>
                        result.status === "rejected",
                );
                // Every page's layout reads the name into the organization
                // context, so a rename refreshes them all, even when another
                // setting failed to save.
                await revalidateServerSidePath(
                    nameSaved ? "/" : "/organization/general",
                    nameSaved ? "layout" : undefined,
                );
                if (failed) {
                    router.refresh();
                    throw failed.reason;
                }
                // What was saved becomes the baseline; edits made while it
                // was saving stay in the fields.
                const current = form.getValues();
                form.reset({ ...data, name });
                form.reset(
                    {
                        ...current,
                        name: current.name === data.name ? name : current.name,
                    },
                    { keepDefaultValues: true },
                );
                router.refresh();

                toast({ description: "Settings saved", variant: "success" });
            } catch (error: any) {
                toast({
                    title: "Error",
                    description:
                        apiErrorMessage(error) ??
                        error?.message ??
                        "Could not save settings.",
                    variant: "danger",
                });
                console.error(error);
            }
        },
    );

    return (
        <Page.Root>
            <form
                className="flex flex-col gap-6"
                onSubmit={handleSubmit(saveSettings)}>
                <Page.Header sticky>
                    <Page.TitleContainer>
                        <Page.Title>General settings</Page.Title>
                        <Page.Description>
                            Settings that apply to every team in this
                            organization.
                        </Page.Description>
                    </Page.TitleContainer>
                    <Page.SaveActions
                        isDirty={isDirty}
                        isSaving={isLoadingSubmitButton}
                        canSave={isValid}
                        onReset={() => form.reset()}
                        onSave={handleSubmit(saveSettings)}
                    />
                </Page.Header>

                <Page.Content className="flex max-w-3xl flex-col gap-10">
                    <SettingsGroup title="Organization">
                        <SettingsRow
                            title="Name"
                            description="How this organization is shown across Kodus."
                            htmlFor="name">
                            <Controller
                                name="name"
                                control={control}
                                render={({ field, fieldState }) => (
                                    <FormControl.Root>
                                        <FormControl.Input>
                                            <Input
                                                {...field}
                                                id="name"
                                                type="text"
                                                maxLength={
                                                    ORGANIZATION_NAME_MAX_LENGTH
                                                }
                                                placeholder="Your organization's name"
                                                error={fieldState.error}
                                                disabled={
                                                    props.organizationName ===
                                                    undefined
                                                }
                                            />
                                        </FormControl.Input>
                                        <FormControl.Error>
                                            {props.organizationName ===
                                            undefined
                                                ? "The name could not be loaded. Reload the page to try again."
                                                : errors.name?.message}
                                        </FormControl.Error>
                                    </FormControl.Root>
                                )}
                            />
                        </SettingsRow>
                        <SettingsRow
                            title="Timezone"
                            description="Dates and times for this organization follow it."
                            htmlFor="timezone"
                            control={
                                <Controller
                                    name="timezone"
                                    control={control}
                                    render={({ field }) => (
                                        <Select
                                            value={field.value}
                                            onValueChange={field.onChange}>
                                            <SelectTrigger
                                                id="timezone"
                                                className="w-48">
                                                <SelectValue placeholder="Select timezone" />
                                            </SelectTrigger>
                                            <SelectContent>
                                                {timezoneOptions.map((opt) => (
                                                    <SelectItem
                                                        key={opt.value}
                                                        value={opt.value}>
                                                        {opt.title}
                                                    </SelectItem>
                                                ))}
                                            </SelectContent>
                                        </Select>
                                    )}
                                />
                            }
                        />
                    </SettingsGroup>

                    <SettingsGroup title="Members">
                        <SettingsRow
                            title="Auto join by email domain"
                            description="People who sign up with your company's email domain join this organization on their own."
                            htmlFor="autoJoinConfig.enabled"
                            control={
                                <Controller
                                    name="autoJoinConfig.enabled"
                                    control={control}
                                    render={({ field }) => (
                                        <Switch
                                            id={field.name}
                                            checked={field.value}
                                            disabled={
                                                needsEmailVerification &&
                                                !field.value
                                            }
                                            onCheckedChange={(v) => {
                                                if (
                                                    needsEmailVerification &&
                                                    v
                                                ) {
                                                    return;
                                                }
                                                field.onChange(v);
                                                form.trigger(
                                                    "autoJoinConfig.domains",
                                                );
                                            }}
                                        />
                                    )}
                                />
                            }>
                            {needsEmailVerification && (
                                <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm">
                                    <span className="text-text-secondary">
                                        Verify your email address to enable or
                                        add auto-join domains.
                                    </span>
                                    <Button
                                        type="button"
                                        variant="secondary"
                                        size="sm"
                                        loading={isSendingVerification}
                                        onClick={handleSendVerificationEmail}>
                                        Send verification email
                                    </Button>
                                </div>
                            )}
                            {autoJoinEnabled && (
                                <Controller
                                    name="autoJoinConfig.domains"
                                    control={control}
                                    render={({ field, fieldState }) => (
                                        <FormControl.Root>
                                            <FormControl.Label htmlFor="autoJoinConfig.domains">
                                                Domains
                                            </FormControl.Label>
                                            <FormControl.Input>
                                                <Input
                                                    id="autoJoinConfig.domains"
                                                    placeholder="e.g., yourcompany.com"
                                                    error={fieldState.error}
                                                    disabled={
                                                        needsEmailVerification
                                                    }
                                                    value={
                                                        field.value?.join(
                                                            ",",
                                                        ) ?? ""
                                                    }
                                                    onChange={(e) => {
                                                        const inputValue =
                                                            e.target.value;
                                                        if (inputValue === "") {
                                                            field.onChange([]);
                                                            return;
                                                        }
                                                        field.onChange(
                                                            inputValue
                                                                .split(/,\s*/)
                                                                .map((d) =>
                                                                    d.trim(),
                                                                ),
                                                        );
                                                    }}
                                                />
                                            </FormControl.Input>
                                            <FormControl.Error>
                                                {
                                                    errors.autoJoinConfig
                                                        ?.domains?.message
                                                }
                                            </FormControl.Error>
                                            <FormControl.Helper>
                                                Separate domains with commas.
                                                Only your own domain is
                                                accepted.
                                            </FormControl.Helper>
                                        </FormControl.Root>
                                    )}
                                />
                            )}
                        </SettingsRow>
                    </SettingsGroup>

                    <SettingsGroup
                        title="Review commands"
                        description={
                            <>
                                Anyone with write access to a repository can
                                start these reviews from a PR comment. Turning
                                one off blocks only the command: automatic
                                reviews keep the mode set in Routing.
                            </>
                        }>
                        {!props.reviewCommandModes && (
                            <p
                                role="alert"
                                className="text-danger px-5 py-4 text-sm">
                                These settings could not be loaded. Reload the
                                page to try again.
                            </p>
                        )}
                        {(
                            [
                                ["heavyBlocked", "Heavy", "--heavy"],
                                // In alpha: outside it, Ultra has no command.
                                ...(ultraEnabled
                                    ? ([
                                          ["ultraBlocked", "Ultra", "--ultra"],
                                      ] as const)
                                    : []),
                            ] as const
                        ).map(([key, mode, flag]) => (
                            <Controller
                                key={key}
                                name={`reviewCommandModes.${key}`}
                                control={control}
                                render={({ field }) => (
                                    <SettingsRow
                                        title={`${mode} review`}
                                        description={
                                            <code className="text-text-secondary text-xs">
                                                @kody review {flag}
                                            </code>
                                        }
                                        htmlFor={field.name}
                                        control={
                                            // On means the command is
                                            // allowed; the stored value is
                                            // whether it is blocked.
                                            <Switch
                                                id={field.name}
                                                aria-label={`Allow ${mode} review by command`}
                                                disabled={
                                                    !props.reviewCommandModes
                                                }
                                                checked={!field.value}
                                                onCheckedChange={(allowed) =>
                                                    field.onChange(!allowed)
                                                }
                                            />
                                        }
                                    />
                                )}
                            />
                        ))}
                    </SettingsGroup>

                    <FixedEgressIpCard
                        initialSetting={props.fixedEgressIp}
                        loadFailed={props.fixedEgressIpLoadFailed}
                    />
                </Page.Content>
            </form>
        </Page.Root>
    );
};
