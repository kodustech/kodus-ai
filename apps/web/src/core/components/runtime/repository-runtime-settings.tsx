"use client";

import NextLink from "next/link";
import { RuntimeErrorState } from "@components/runtime/empty-state";
import { RuntimeSection } from "@components/runtime/section";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { Skeleton } from "@components/ui/skeleton";
import { Switch } from "@components/ui/switch";
import {
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableHeader,
    TableRow,
} from "@components/ui/table";
import { toast } from "@components/ui/toaster/use-toast";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import type {
    RuntimeMode,
    RuntimeRepositorySettings,
    RuntimeWhoCanAsk,
} from "@services/runtime/contracts";
import {
    RUNTIME_MODE_OPTIONS,
    WHO_CAN_ASK_OPTIONS,
} from "@services/runtime/labels";
import {
    membershipsByRepository,
    ownModeNote,
    repositoryChangeError,
    type RepositoryMembership,
} from "@services/runtime/model/environment-repositories";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import { modeOf } from "@services/runtime/model/rules";
import {
    useRuntimeEnvironments,
    useRuntimeSettings,
    useUpdateEnvironmentRepository,
    useUpdateRuntimeRepositorySettings,
} from "@services/runtime/queries";

const repositoryPage = (repositoryId: string) =>
    `/settings/code-review/${encodeURIComponent(repositoryId)}/kody-runtime`;

/**
 * One repository's Runtime settings: when the Runtime runs (`mode`, the one
 * on/off switch the UI writes; the API derives `pilot` from it) and who may
 * ask for it, plus the save that both selects share.
 */
const useRepositoryRuntime = (repository: RuntimeRepositorySettings) => {
    const canEdit = usePermission(
        Action.Update,
        ResourceType.CodeReviewSettings,
        repository.repositoryId,
    );
    const update = useUpdateRuntimeRepositorySettings();
    const name = repository.repositoryName ?? repository.repositoryId;
    const save = (patch: {
        mode?: RuntimeMode;
        whoCanAsk?: RuntimeWhoCanAsk;
    }) =>
        update.mutate(
            { repositoryId: repository.repositoryId, ...patch },
            {
                onError: (error) =>
                    toast({
                        variant: "danger",
                        title: `Couldn't save ${name}`,
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                        }),
                    }),
            },
        );
    return {
        name,
        mode: modeOf(repository),
        hasRules: (repository.rules?.length ?? 0) > 0,
        disabled: !canEdit || update.isPending,
        save,
    };
};

const ModeSelect = ({
    repository,
    className = "w-48",
}: {
    repository: RuntimeRepositorySettings;
    className?: string;
}) => {
    const { name, mode, hasRules, disabled, save } =
        useRepositoryRuntime(repository);
    return (
        <Select
            value={mode}
            disabled={disabled}
            onValueChange={(value) => save({ mode: value as RuntimeMode })}>
            <SelectTrigger
                className={className}
                aria-label={`When Kody Runtime runs on ${name}`}>
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                {RUNTIME_MODE_OPTIONS.map((option) => (
                    <SelectItem
                        key={option.value}
                        value={option.value}
                        // Rules need rules: they are written on the repository's page.
                        disabled={option.value === "rules" && !hasRules}>
                        {option.label}
                        {option.value === "rules" && hasRules
                            ? ` (${repository.rules!.length})`
                            : ""}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
};

const WhoCanAskSelect = ({
    repository,
    className = "w-64",
}: {
    repository: RuntimeRepositorySettings;
    className?: string;
}) => {
    const { name, mode, disabled, save } = useRepositoryRuntime(repository);
    return (
        <Select
            value={repository.whoCanAsk}
            disabled={disabled || mode === "off"}
            onValueChange={(value) =>
                save({ whoCanAsk: value as RuntimeWhoCanAsk })
            }>
            <SelectTrigger
                className={className}
                aria-label={`Who may ask @kody runtime on ${name}`}>
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                {WHO_CAN_ASK_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                        {option.label}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
};

/** One table row of the organization's repositories. Rules are edited on the repository's Runtime page. */
const RepositoryRow = ({
    repository,
    note,
}: {
    repository: RuntimeRepositorySettings;
    /** It is a member of another environment: what its own mode governs (ownModeNote). */
    note?: string;
}) => {
    const name = repository.repositoryName ?? repository.repositoryId;
    return (
        <TableRow>
            <TableCell className="font-medium">
                <NextLink
                    href={repositoryPage(repository.repositoryId)}
                    className="hover:underline">
                    {name}
                </NextLink>
                {note ? (
                    <p className="text-text-secondary mt-1 max-w-sm text-xs font-normal">
                        {note}
                    </p>
                ) : null}
            </TableCell>
            <TableCell>
                <ModeSelect repository={repository} />
            </TableCell>
            <TableCell>
                <WhoCanAskSelect repository={repository} />
            </TableCell>
        </TableRow>
    );
};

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

/**
 * "Kody Runtime" on a Code Review routing page. The global scope shows every
 * repository in a table; the repository scope also controls which environments
 * receive its pull requests.
 */
export const RuntimeRoutingSection = ({
    repositoryId,
    destinationsOnly = false,
}: {
    /** `"global"` for the organization's page, else the repository's id. */
    repositoryId: string;
    /** Still expose environment membership routing when review models are unavailable. */
    destinationsOnly?: boolean;
}) => {
    const global = repositoryId === "global";
    const settings = useRuntimeSettings(!destinationsOnly);
    const environments = useRuntimeEnvironments();
    const memberships = membershipsByRepository(environments.data ?? []);
    const managedEnvironmentIds = new Set(
        environments.data
            ?.filter((env) => env.managed)
            .map((env) => env.environmentId),
    );
    const repositoryEnvironments = memberships
        .get(repositoryId)
        ?.filter((membership) =>
            managedEnvironmentIds.has(membership.environmentId),
        );
    const canManageEnvironments = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );
    const repositories = settings.data?.repositories ?? [];
    const repository = global
        ? undefined
        : repositories.find((r) => r.repositoryId === repositoryId);

    return (
        <RuntimeSection
            id="runtime-routing"
            title="Kody Runtime"
            description={
                destinationsOnly
                    ? undefined
                    : global
                      ? "When Kody Runtime runs on each repository's own environment, and who may ask for it. Turning a repository on creates its environment; a member of another environment runs there by that environment's settings. Rules are written on the repository's Runtime page. Saved as you change it."
                      : "Run rules and comment permissions for this repository’s own environment. Saved as you change them."
            }>
            {destinationsOnly ? null : settings.isLoading ? (
                <Skeleton className="h-32 w-full" />
            ) : settings.isError ? (
                // Never a table of defaults: it would read as saved, and a change would overwrite.
                <RuntimeErrorState
                    what="the Runtime settings"
                    error={settings.error}
                    onRetry={() => settings.refetch()}
                />
            ) : global ? (
                repositories.length === 0 ? (
                    <p className="text-text-secondary text-sm">
                        No repository connected.
                    </p>
                ) : (
                    <TableContainer>
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Repository</TableHead>
                                    <TableHead>Runs</TableHead>
                                    <TableHead>
                                        Who may ask @kody runtime
                                    </TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {repositories.map((r) => (
                                    <RepositoryRow
                                        key={r.repositoryId}
                                        repository={r}
                                        note={ownModeNote(
                                            memberships.get(r.repositoryId),
                                        )}
                                    />
                                ))}
                            </TableBody>
                        </Table>
                    </TableContainer>
                )
            ) : repository ? (
                <div className="flex flex-wrap items-center gap-6">
                    <div className="flex flex-col gap-1.5 text-sm">
                        <span className="text-text-secondary">Runs</span>
                        <ModeSelect repository={repository} />
                    </div>
                    <div className="flex flex-col gap-1.5 text-sm">
                        <span className="text-text-secondary">
                            Who may ask @kody runtime
                        </span>
                        <WhoCanAskSelect repository={repository} />
                    </div>
                </div>
            ) : (
                <p className="text-text-secondary text-sm">
                    This repository is not in the Runtime settings yet.
                </p>
            )}
            {!global &&
                (environments.isError ? (
                    <RuntimeErrorState
                        what="the environments for this repository"
                        error={environments.error}
                        onRetry={() => environments.refetch()}
                    />
                ) : (
                    !!repositoryEnvironments?.length && (
                        <section
                            aria-labelledby="runtime-trigger-heading"
                            className="border-border border-t pt-4">
                            <h3
                                id="runtime-trigger-heading"
                                className="text-text-primary text-sm font-medium">
                                Environments that test this repository
                            </h3>
                            <p className="text-text-secondary mt-1 text-sm">
                                Select where these pull requests run. Each
                                environment follows the rules of its primary
                                repository.
                            </p>
                            <ul className="divide-border mt-2 divide-y">
                                {repositoryEnvironments.map((membership) => (
                                    <EnvironmentTrigger
                                        key={membership.environmentId}
                                        membership={membership}
                                        repositoryId={repositoryId}
                                        canManage={canManageEnvironments}
                                    />
                                ))}
                            </ul>
                        </section>
                    )
                ))}
        </RuntimeSection>
    );
};
