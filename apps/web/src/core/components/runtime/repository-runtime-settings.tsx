"use client";

import { useState } from "react";
import NextLink from "next/link";
import { RuntimeErrorState } from "@components/runtime/empty-state";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
} from "@components/ui/card";
import { Heading } from "@components/ui/heading";
import { Page } from "@components/ui/page";
import { Skeleton } from "@components/ui/skeleton";
import { Switch } from "@components/ui/switch";
import { toast } from "@components/ui/toaster/use-toast";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import type { RuntimeRepositorySettings } from "@services/runtime/contracts";
import {
    membershipsByRepository,
    repositoryChangeError,
    type RepositoryMembership,
} from "@services/runtime/model/environment-repositories";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import { draftOf, sameDraft, toPayload } from "@services/runtime/model/rules";
import {
    useRuntimeEnvironments,
    useRuntimeSettings,
    useUpdateEnvironmentRepository,
    useUpdateRuntimeRepositorySettings,
} from "@services/runtime/queries";

import { RunPolicy } from "./run-policy";

const EnvironmentTrigger = ({
    membership,
    repositoryId,
    canManage,
}: {
    membership: RepositoryMembership;
    repositoryId: string;
    canManage: boolean;
}) => {
    const update = useUpdateEnvironmentRepository();
    const checked = update.isPending
        ? (update.variables?.triggers ?? membership.triggers)
        : membership.triggers;

    return (
        <li className="flex items-center justify-between gap-4 py-3">
            <div className="min-w-0">
                <NextLink
                    href={`/runtime/environments/${encodeURIComponent(membership.environmentId)}`}
                    className="text-text-primary text-sm font-medium wrap-anywhere hover:underline">
                    {membership.name}
                </NextLink>
                {update.isError && (
                    <p role="alert" className="text-danger text-xs">
                        {repositoryChangeError(update.error)}
                    </p>
                )}
            </div>
            <Switch
                size="sm"
                checked={checked}
                disabled={!canManage}
                loading={update.isPending}
                aria-label={`Run this repository's pull requests in ${membership.name}`}
                onCheckedChange={(triggers) =>
                    update.mutate({
                        environmentId: membership.environmentId,
                        repositoryId,
                        triggers,
                    })
                }
            />
        </li>
    );
};

const RunPolicyForm = ({
    repositoryId,
    repository,
    ownEnvironment,
}: {
    repositoryId: string;
    repository?: RuntimeRepositorySettings;
    ownEnvironment?: RepositoryMembership;
}) => {
    const initial = draftOf(repository);
    const [draft, setDraft] = useState(initial);
    const update = useUpdateRuntimeRepositorySettings();
    const canEdit = usePermission(
        Action.Update,
        ResourceType.CodeReviewSettings,
        repositoryId,
    );
    const payload = toPayload(draft);
    const dirty = !sameDraft(draft, initial);

    const save = () => {
        if (!payload.ok) return;
        update.mutate(
            { repositoryId, ...payload.body },
            {
                onSuccess: () =>
                    toast({
                        variant: "success",
                        description:
                            draft.mode !== "off" && !ownEnvironment
                                ? "Saved. Kody is setting up an environment for this repository."
                                : "Runtime settings saved",
                    }),
                onError: (error) =>
                    toast({
                        variant: "danger",
                        title: "Couldn't save the Runtime settings",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                        }),
                    }),
            },
        );
    };

    return (
        <div>
            <Heading variant="h3" className="text-sm">
                {ownEnvironment
                    ? `Run policy for ${ownEnvironment.name}`
                    : "Run policy for its own environment"}
            </Heading>
            <p className="text-text-secondary mt-1 text-sm">
                {ownEnvironment
                    ? "Applies to all pull requests routed to this environment."
                    : "Choosing On request or Rules creates an environment with this repository as primary."}
            </p>
            <RunPolicy
                draft={draft}
                onChange={setDraft}
                disabled={!canEdit || update.isPending}
            />
            <div className="flex flex-wrap items-center justify-end gap-3">
                {dirty && !payload.ok && (
                    <p className="text-warning mr-auto text-sm" role="status">
                        {payload.error}
                    </p>
                )}
                <Page.SaveActions
                    isDirty={dirty}
                    isSaving={update.isPending}
                    canSave={canEdit && payload.ok}
                    onReset={() => setDraft(initial)}
                    onSave={save}
                    saveLabel="Save Runtime settings"
                />
            </div>
        </div>
    );
};

/** Runtime settings in the repository scope of Code Review Routing. */
export const RuntimeRoutingSection = ({
    repositoryId,
}: {
    repositoryId: string;
}) => {
    const settings = useRuntimeSettings();
    const environments = useRuntimeEnvironments();
    const memberships =
        membershipsByRepository(
            (environments.data ?? []).filter((env) => env.managed),
        ).get(repositoryId) ?? [];
    const ownEnvironment = memberships.find(({ role }) => role === "primary");
    const canManageEnvironments = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );
    const repository = settings.data?.repositories.find(
        (r) => r.repositoryId === repositoryId,
    );

    return (
        <Card
            color="lv1"
            id="runtime-routing"
            role="region"
            aria-label="Kody Runtime"
            className="scroll-mt-32">
            <CardHeader>
                <Heading variant="h3">Kody Runtime</Heading>
                <CardDescription>
                    Choose where pull requests from this repository are tested.
                </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-6">
                <div className="grid items-start gap-3 sm:grid-cols-[12rem_minmax(0,1fr)]">
                    <Heading variant="h3" className="text-sm">
                        Environments
                    </Heading>
                    {environments.isLoading ? (
                        <Skeleton className="h-6 w-full sm:max-w-80" />
                    ) : environments.isError ? (
                        <RuntimeErrorState
                            what="the environments for this repository"
                            error={environments.error}
                            onRetry={() => environments.refetch()}
                        />
                    ) : memberships.length ? (
                        <div>
                            <ul className="divide-card-lv3 -mt-3 divide-y">
                                {memberships.map((membership) => (
                                    <EnvironmentTrigger
                                        key={membership.environmentId}
                                        membership={membership}
                                        repositoryId={repositoryId}
                                        canManage={canManageEnvironments}
                                    />
                                ))}
                            </ul>
                            <p className="text-text-secondary text-xs">
                                Each environment uses the run policy of its
                                primary repository.
                            </p>
                        </div>
                    ) : (
                        <p className="text-text-secondary text-sm">
                            Add this repository to an environment to route its
                            pull requests there.
                        </p>
                    )}
                </div>
                <div className="border-card-lv3 border-t pt-6">
                    {settings.isLoading || environments.isLoading ? (
                        <Skeleton className="h-28 w-full" />
                    ) : settings.isError || !settings.data ? (
                        <RuntimeErrorState
                            what="the Runtime settings"
                            error={settings.error}
                            onRetry={() => settings.refetch()}
                        />
                    ) : (
                        <RunPolicyForm
                            key={JSON.stringify([repositoryId, repository])}
                            repositoryId={repositoryId}
                            repository={repository}
                            ownEnvironment={ownEnvironment}
                        />
                    )}
                </div>
            </CardContent>
        </Card>
    );
};
