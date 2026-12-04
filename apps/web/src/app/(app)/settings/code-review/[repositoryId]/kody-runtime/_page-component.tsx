"use client";

import { RuntimeErrorState } from "@components/runtime/empty-state";
import { RuntimeRoutingSection } from "@components/runtime/repository-runtime-settings";
import { SimulateOnPastPrs } from "@components/runtime/simulate-on-past-prs";
import { Card, CardContent, CardHeader } from "@components/ui/card";
import { Heading } from "@components/ui/heading";
import { Link } from "@components/ui/link";
import { Page } from "@components/ui/page";
import { Skeleton } from "@components/ui/skeleton";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    membershipsByRepository,
    ownModeNote,
} from "@services/runtime/model/environment-repositories";
import { modeOf } from "@services/runtime/model/rules";
import {
    useRuntimeEnvironments,
    useRuntimeRuns,
    useRuntimeSettings,
} from "@services/runtime/queries";
import { ArrowUpRight } from "lucide-react";

import { useCodeReviewConfig } from "../../../_components/context";
import { useCodeReviewRouteParams } from "../../../_hooks";
import { resolvedRuntimePolicy } from "../routing/_components/proof-policy-control";
import type { RuntimePolicy } from "../routing/_components/runtime-policy-preview";
import { RuntimeStatusStrip } from "./_components/runtime-cards";

const TRIGGER_LABELS: Record<RuntimePolicy, string> = {
    off: "Off",
    manual: "On request",
    risk: "When risk is found",
    automatic: "All eligible PRs",
};

const RepositoryProofSections = ({
    repositoryId,
}: {
    repositoryId: string;
}) => {
    const settings = useRuntimeSettings();
    const environments = useRuntimeEnvironments();
    const runs = useRuntimeRuns({ repositoryId });
    const canEdit = usePermission(
        Action.Update,
        ResourceType.CodeReviewSettings,
        repositoryId,
    );

    if (settings.isLoading) {
        return (
            <div className="flex flex-col gap-5">
                <Skeleton className="h-12 w-full rounded-xl" />
                <Skeleton className="h-64 w-full rounded-xl" />
            </div>
        );
    }

    if (settings.isError || !settings.data) {
        return (
            <RuntimeErrorState
                what="the Proof settings"
                error={settings.error}
                onRetry={() => settings.refetch()}
            />
        );
    }

    const saved = settings.data.repositories.find(
        (r) => r.repositoryId === repositoryId,
    );
    const mode = modeOf(saved);
    const environment = environments.data?.find(
        (e) => e.repositoryId === repositoryId,
    );
    const note = ownModeNote(
        membershipsByRepository(environments.data ?? []).get(repositoryId),
    );
    const repositoryName = saved?.repositoryName ?? environment?.repositoryName;

    return (
        <div className="flex flex-col gap-5">
            <RuntimeStatusStrip
                mode={mode}
                environment={environment}
                environmentsError={environments.isError}
                runs={runs.data}
                isLoading={environments.isLoading}
            />
            {note ? (
                <p
                    role="note"
                    className="text-text-secondary border-card-lv3/60 bg-card-lv1 rounded-xl border px-4 py-3 text-sm">
                    {note}
                </p>
            ) : null}
            <Card
                color="lv1"
                role="region"
                aria-label="PR rules and environments"
                className="border-card-lv3/60 border">
                <CardHeader className="border-card-lv3/45 border-b px-5 py-4 sm:px-6">
                    <Heading variant="h3">PR rules and environments</Heading>
                    <p className="text-text-secondary text-sm">
                        Choose which environments run this repository&apos;s
                        pull requests, who can trigger{" "}
                        <code className="border-card-lv3/50 bg-card-lv2 rounded-md border px-1.5 py-0.5 font-mono text-xs">
                            @kody runtime
                        </code>
                        , and path or label rules.
                    </p>
                </CardHeader>
                <CardContent className="px-5 py-4 sm:px-6">
                    <RuntimeRoutingSection repositoryId={repositoryId} />
                </CardContent>
            </Card>
            <Card
                id="simulate"
                color="lv1"
                className="border-card-lv3/60 flex scroll-mt-24 flex-col gap-3 border px-5 py-4 sm:px-6">
                <div className="flex flex-col gap-0.5">
                    <span className="text-text-primary text-sm font-semibold">
                        Simulate on past PRs
                    </span>
                    <span className="text-text-secondary text-xs">
                        Dry-run Proof on past pull requests. Nothing is posted
                        to your repository.
                    </span>
                </div>
                <SimulateOnPastPrs
                    environmentId={environment?.environmentId}
                    repositoryName={repositoryName}
                    canEdit={canEdit}
                />
            </Card>
        </div>
    );
};

export const KodyRuntimeRepositoryPage = () => {
    const { repositoryId, directoryId } = useCodeReviewRouteParams();
    const config = useCodeReviewConfig();
    const currentPolicy = resolvedRuntimePolicy(
        config?.runtimePolicy?.mode?.value as RuntimePolicy | undefined,
        config?.runtimeEnabled?.value,
        config?.runtimePolicy?.riskUnavailable?.value as
            | "off"
            | "manual"
            | undefined,
    );
    const routingHref = `/settings/code-review/${encodeURIComponent(repositoryId)}/routing#runtime-routing`;

    if (repositoryId === "global") {
        return (
            <Page.Root>
                <Page.Header>
                    <Page.TitleContainer>
                        <Page.Title>Proof</Page.Title>
                        <Page.Description>
                            PR rules and environments are configured per
                            repository.
                        </Page.Description>
                    </Page.TitleContainer>
                </Page.Header>
                <Page.Content>
                    <div className="border-card-lv3/60 bg-card-lv1 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-5 py-4 text-sm sm:px-6">
                        <span className="text-text-secondary">
                            Pick a repository in the scope selector for
                            repository rules, or configure when Proof runs in{" "}
                            <Link
                                href="/settings/code-review/global/routing#runtime-routing"
                                className="text-text-primary font-medium">
                                Routing
                            </Link>
                            .
                        </span>
                        <Link
                            href="/runtime/environments"
                            noHoverUnderline
                            className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors">
                            Environments
                            <ArrowUpRight className="size-3.5" />
                        </Link>
                    </div>
                </Page.Content>
            </Page.Root>
        );
    }

    if (directoryId) {
        return (
            <Page.Root>
                <Page.Header>
                    <Page.TitleContainer>
                        <Page.Title>Proof</Page.Title>
                        <Page.Description>
                            Proof runs at the repository level. Folders inherit
                            the repository policy.
                        </Page.Description>
                    </Page.TitleContainer>
                </Page.Header>
            </Page.Root>
        );
    }

    return (
        <Page.Root>
            <Page.Header>
                <Page.TitleContainer>
                    <Page.Title>Proof</Page.Title>
                    <Page.Description>
                        Manage PR rules, linked environments, and past-PR
                        simulations for this repository.
                    </Page.Description>
                </Page.TitleContainer>
            </Page.Header>

            <Page.Content className="gap-5">
                <div className="border-card-lv3/60 bg-card-lv1 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-5 py-3.5 text-sm sm:px-6">
                    <span className="text-text-secondary">
                        Trigger policy:{" "}
                        <span className="text-text-primary font-medium">
                            {TRIGGER_LABELS[currentPolicy.policy]}
                        </span>
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                        <Link
                            href={routingHref}
                            noHoverUnderline
                            className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors">
                            Configure in Routing
                            <ArrowUpRight className="size-3.5" />
                        </Link>
                        <Link
                            href="/runtime/environments"
                            noHoverUnderline
                            className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors">
                            Environments
                            <ArrowUpRight className="size-3.5" />
                        </Link>
                    </div>
                </div>

                <RepositoryProofSections repositoryId={repositoryId} />
            </Page.Content>
        </Page.Root>
    );
};
