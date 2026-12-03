"use client";

import { RuntimeErrorState } from "@components/runtime/empty-state";
import { SimulateOnPastPrs } from "@components/runtime/simulate-on-past-prs";
import { Card } from "@components/ui/card";
import { Link } from "@components/ui/link";
import { Page } from "@components/ui/page";
import { Skeleton } from "@components/ui/skeleton";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import type { RuntimeRepositorySettings } from "@services/runtime/contracts";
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

import { useCodeReviewRouteParams } from "../../../_hooks";
import {
    RuntimeHowItWorks,
    RuntimeStatusStrip,
    WhatKodyChecks,
} from "./_components/runtime-cards";

const RepositoryRuntimeOverview = ({
    repositoryId,
    saved,
}: {
    repositoryId: string;
    saved?: RuntimeRepositorySettings;
}) => {
    const mode = modeOf(saved);
    const environments = useRuntimeEnvironments();
    const runs = useRuntimeRuns({ repositoryId });
    const canEdit = usePermission(
        Action.Update,
        ResourceType.CodeReviewSettings,
        repositoryId,
    );
    const environment = environments.data?.find(
        (e) => e.repositoryId === repositoryId,
    );
    // A member of another environment: its PRs run there by that environment's settings; the mode here is for its own.
    const note = ownModeNote(
        membershipsByRepository(environments.data ?? []).get(repositoryId),
    );
    const repositoryName = saved?.repositoryName ?? environment?.repositoryName;
    const routingHref = `/settings/code-review/${encodeURIComponent(repositoryId)}/routing#runtime-routing`;

    return (
        <Page.Root>
            <Page.Header>
                <Page.TitleContainer>
                    <Page.Title>Runtime</Page.Title>
                    <Page.Description>
                        Kody boots this app on a throwaway machine, runs the
                        pull request against it and posts what broke, with the
                        command and the output.
                    </Page.Description>
                </Page.TitleContainer>
            </Page.Header>

            <Page.Content className="gap-6">
                <RuntimeStatusStrip
                    mode={mode}
                    environment={environment}
                    environmentsError={environments.isError}
                    runs={runs.data}
                    isLoading={environments.isLoading}
                />
                <div className="flex flex-col gap-6 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(20rem,26rem)] lg:items-start">
                    <div className="flex flex-col gap-8">
                        {note ? (
                            <p
                                role="note"
                                className="text-text-secondary border-card-lv3 rounded-xl border px-4 py-3 text-sm">
                                {note}
                            </p>
                        ) : null}
                        <div className="text-text-secondary text-sm">
                            Manage Run triggers, rules and comment permissions
                            in <Link href={routingHref}>Routing</Link>.
                        </div>
                        <WhatKodyChecks />
                    </div>
                    <aside className="flex flex-col gap-4 lg:sticky lg:top-24">
                        <RuntimeHowItWorks
                            mode={mode}
                            rulesCount={saved?.rules?.length ?? 0}
                            environment={environment}
                        />
                        <Card
                            id="simulate"
                            color="lv1"
                            className="flex scroll-mt-24 flex-col gap-3 px-5 py-4">
                            <span className="flex flex-col">
                                <span className="text-text-primary text-sm font-medium">
                                    Simulate on past PRs
                                </span>
                                <span className="text-text-secondary text-xs">
                                    Runs on past pull requests. Nothing is
                                    posted.
                                </span>
                            </span>
                            <SimulateOnPastPrs
                                environmentId={environment?.environmentId}
                                repositoryName={repositoryName}
                                canEdit={canEdit}
                            />
                        </Card>
                    </aside>
                </div>
            </Page.Content>
        </Page.Root>
    );
};

export const KodyRuntimeRepositoryPage = () => {
    const { repositoryId } = useCodeReviewRouteParams();
    const settings = useRuntimeSettings();

    if (repositoryId === "global") {
        return (
            <Page.Root>
                <Page.Content>
                    <p className="text-text-secondary text-sm">
                        Kody Runtime is set per repository. Pick a repository in
                        the scope selector.
                    </p>
                </Page.Content>
            </Page.Root>
        );
    }
    if (settings.isLoading) {
        return (
            <Page.Root>
                <Page.Content className="gap-6">
                    <Skeleton className="h-12 w-full rounded-xl" />
                    <Skeleton className="h-64 w-full rounded-xl" />
                </Page.Content>
            </Page.Root>
        );
    }
    // A failed load cannot tell us whether Runtime is on for this repository.
    if (settings.isError || !settings.data) {
        return (
            <Page.Root>
                <Page.Content>
                    <RuntimeErrorState
                        what="the Runtime settings"
                        error={settings.error}
                        onRetry={() => settings.refetch()}
                    />
                </Page.Content>
            </Page.Root>
        );
    }
    const saved = settings.data.repositories.find(
        (r) => r.repositoryId === repositoryId,
    );
    return (
        <RepositoryRuntimeOverview repositoryId={repositoryId} saved={saved} />
    );
};
