"use client";

import { useState } from "react";
import NextLink from "next/link";
import { OutboundAccessSection } from "@components/runtime/egress-access";
import { MachineHostPrice } from "@components/runtime/machine-host-price";
import { RuntimePreviewSettingsSection } from "@components/runtime/preview-settings";
import { RuntimeHeader } from "@components/runtime/runtime-header";
import { RuntimeSecretsSection } from "@components/runtime/runtime-secrets";
import { SandboxCapacitySection } from "@components/runtime/sandbox-capacity";
import { RuntimeSection } from "@components/runtime/section";
import { Button } from "@components/ui/button";
import { Input } from "@components/ui/input";
import { Page } from "@components/ui/page";
import { Skeleton } from "@components/ui/skeleton";
import { toast } from "@components/ui/toaster/use-toast";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import { RUNTIME_USAGE_HREF } from "@services/runtime/model/usage-report";
import {
    useRuntimeCells,
    useRuntimeSettings,
    useUpdateRuntimeOrgSettings,
} from "@services/runtime/queries";
import { ArrowUpRight, ServerIcon } from "lucide-react";
import { isSelfHosted } from "src/core/utils/self-hosted";

const tokens = (n: number) => n.toLocaleString("en-US");

/**
 * What applies, in words: empty is the deployment's default (never "no
 * limit"), and a value stored above the maximum gets the maximum.
 */
const tokenBudgetHint = (
    value: number | null | undefined,
    defaultPerDay: number | undefined,
    maxPerDay: number | undefined,
) => {
    if (defaultPerDay === undefined || maxPerDay === undefined) return null;
    const range =
        maxPerDay > defaultPerDay
            ? `You can set up to ${tokens(maxPerDay)}.`
            : "You can lower it.";
    const above =
        value != null && value > maxPerDay
            ? `Above the maximum: ${tokens(maxPerDay)} tokens per day apply. `
            : "";
    return `${above}Empty, the default of ${tokens(defaultPerDay)} tokens per day applies. ${range}`;
};

const TokenBudget = ({
    value,
    defaultPerDay,
    maxPerDay,
    canEdit,
}: {
    value: number | null | undefined;
    defaultPerDay: number | undefined;
    maxPerDay: number | undefined;
    canEdit: boolean;
}) => {
    // Remounted with a new `key` when the saved value changes.
    const [draft, setDraft] = useState(value != null ? String(value) : "");
    const update = useUpdateRuntimeOrgSettings();
    const parsed = draft.trim() === "" ? null : Number(draft);
    const valid =
        parsed === null ||
        (Number.isInteger(parsed) &&
            parsed > 0 &&
            (maxPerDay === undefined || parsed <= maxPerDay));
    const hint = tokenBudgetHint(value, defaultPerDay, maxPerDay);
    // What the draft needs, while it cannot be saved (the hint speaks of the saved value).
    const invalidDraft = valid
        ? null
        : maxPerDay !== undefined
          ? `Enter a whole number from 1 to ${tokens(maxPerDay)}, or leave it empty for the default.`
          : "Enter a whole number from 1, or leave it empty for the default.";
    const dirty = (value ?? null) !== parsed;

    const commit = () => {
        if (!canEdit || !valid || !dirty || update.isPending) return;
        update.mutate(
            { tokenBudgetPerDay: parsed },
            {
                onSuccess: () =>
                    toast({
                        variant: "success",
                        title: "Token budget saved",
                    }),
                onError: (error) =>
                    toast({
                        variant: "danger",
                        title: "Couldn't save the token budget",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                        }),
                    }),
            },
        );
    };

    return (
        <div className="flex flex-col gap-2">
            <form
                className="flex flex-wrap items-center gap-3"
                onSubmit={(event) => {
                    event.preventDefault();
                    commit();
                }}>
                {/* Input's wrapper grows (flex-1): a fixed-width box keeps the field short. */}
                <div className="w-56">
                    <Input
                        type="number"
                        min={1}
                        step={1}
                        inputMode="numeric"
                        aria-label="Tokens per day"
                        aria-invalid={!valid}
                        max={maxPerDay}
                        placeholder={
                            defaultPerDay !== undefined
                                ? `${tokens(defaultPerDay)} (default)`
                                : "Default"
                        }
                        value={draft}
                        disabled={!canEdit || update.isPending}
                        onChange={(event) => setDraft(event.target.value)}
                        onBlur={commit}
                    />
                </div>
                <span className="text-text-tertiary text-sm">
                    tokens per day
                </span>
            </form>
            {invalidDraft && (
                <p className="text-danger text-sm" role="alert">
                    {invalidDraft}
                </p>
            )}
            {hint && <p className="text-text-secondary text-sm">{hint}</p>}
        </div>
    );
};

export const RuntimeOrgSettingsPage = () => {
    const settings = useRuntimeSettings(true, 5000);
    // The token budget, the exercised-lines threshold and the host price are organization-wide.
    const canEditOrg = usePermission(
        Action.Update,
        ResourceType.OrganizationSettings,
    );
    const canManageRuntime = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );
    // GET /runtime/egress: Read on RuntimeEnvironment (a billing manager has none).
    const canReadEgress = usePermission(
        Action.Read,
        ResourceType.RuntimeEnvironment,
    );
    const cells = useRuntimeCells(canManageRuntime);
    const hasOwnHosts =
        isSelfHosted || cells.data?.some((cell) => cell.owner === "customer");

    const hostPrice = settings.data?.machineUsdPerHostHour;

    return (
        <Page.Root>
            <RuntimeHeader />
            <Page.Content className="gap-5">
                <div className="border-card-lv3/60 bg-card-lv1 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-5 py-3.5 text-sm">
                    <span className="text-text-secondary">
                        Configure when Proof runs on pull requests in{" "}
                        <NextLink
                            href="/settings/code-review/global/routing"
                            className="text-text-primary font-medium underline-offset-2 hover:underline">
                            Code Review → Routing
                        </NextLink>
                        .
                    </span>
                    <div className="flex flex-wrap items-center gap-3">
                        <NextLink
                            href="/settings/subscription"
                            className="text-text-secondary inline-flex items-center gap-1 text-xs hover:underline">
                            Billing &amp; allowance{" "}
                            <ArrowUpRight className="size-3.5" />
                        </NextLink>
                        <NextLink
                            href={RUNTIME_USAGE_HREF}
                            className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors">
                            Machine time &amp; cost
                            <ArrowUpRight className="size-3.5" />
                        </NextLink>
                    </div>
                </div>

                <RuntimeSection
                    title="Token budget"
                    description="Daily LLM limit for all Runs. When it runs out, new Runs are skipped.">
                    {settings.isLoading ? (
                        <Skeleton className="h-10 w-80" />
                    ) : settings.data ? (
                        <TokenBudget
                            key={String(settings.data.tokenBudgetPerDay ?? "")}
                            value={settings.data.tokenBudgetPerDay}
                            defaultPerDay={
                                settings.data.tokenBudgetPerDayDefault
                            }
                            maxPerDay={settings.data.tokenBudgetPerDayMax}
                            canEdit={canEditOrg}
                        />
                    ) : (
                        <p className="text-text-secondary text-sm">
                            Available once the settings load.
                        </p>
                    )}
                </RuntimeSection>

                {/* PATCH /runtime/settings: Update on OrganizationSettings, as the token budget. */}
                {hasOwnHosts && (
                    <RuntimeSection
                        title="Price of your own hosts"
                        description="Cost of one hour on your own hosts, to price machine time.">
                        {settings.isLoading ? (
                            <Skeleton className="h-10 w-80" />
                        ) : hostPrice !== undefined ? (
                            <MachineHostPrice
                                key={String(hostPrice ?? "")}
                                value={hostPrice}
                                canEdit={canEditOrg}
                            />
                        ) : (
                            <p className="text-text-secondary text-sm">
                                Available once the settings load.
                            </p>
                        )}
                    </RuntimeSection>
                )}

                {/* /runtime/cells/registration-tokens is the org owner's (checkRole OWNER). */}
                {canManageRuntime && (
                    <RuntimeSection
                        title="Own hosts"
                        description="Run Kodus machines on a Linux host of your own."
                        aside={
                            <NextLink href="/runtime/settings/cells">
                                <Button
                                    size="md"
                                    variant="secondary"
                                    decorative
                                    leftIcon={<ServerIcon />}>
                                    {hasOwnHosts
                                        ? "Open hosts"
                                        : "Connect a host"}
                                </Button>
                            </NextLink>
                        }>
                        <p className="text-text-tertiary text-xs">
                            Registration tokens work once, for 15 minutes.
                        </p>
                    </RuntimeSection>
                )}

                {/* GET /runtime/egress is every environment reader's; changes are the owner's. */}
                {canReadEgress && (
                    <OutboundAccessSection canChange={canManageRuntime} />
                )}

                {/* /runtime/secrets is the org owner's (checkRole OWNER). */}
                {canManageRuntime && <RuntimeSecretsSection />}

                {/* /runtime/settings/preview and the preview activity are the org owner's (checkRole OWNER). */}
                {canManageRuntime && <RuntimePreviewSettingsSection />}

                {/* /sandbox-capacity is the org owner's and self-hosted only (404 on Kodus Cloud). */}
                {canManageRuntime && isSelfHosted && <SandboxCapacitySection />}
            </Page.Content>
        </Page.Root>
    );
};
