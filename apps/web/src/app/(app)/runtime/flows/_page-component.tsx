"use client";

import { useEffect, useMemo, useState } from "react";
import NextLink from "next/link";
import {
    RuntimeEmptyState,
    RuntimeErrorState,
} from "@components/runtime/empty-state";
import { ProofHeader } from "@components/runtime/proof-header";
import { Button } from "@components/ui/button";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@components/ui/command";
import { Label } from "@components/ui/label";
import { Page } from "@components/ui/page";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@components/ui/popover";
import { Skeleton } from "@components/ui/skeleton";
import { Switch } from "@components/ui/switch";
import { toast } from "@components/ui/toaster/use-toast";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import type { RuntimeEnvironment } from "@services/runtime/contracts";
import {
    ENVIRONMENT_SECTION,
    environmentHref,
} from "@services/runtime/model/environment";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import {
    useEnvironmentSuite,
    useRuntimeEnvironments,
    useUpdateEnvironmentSettings,
} from "@services/runtime/queries";
import {
    ArrowUpRightIcon,
    CheckIcon,
    ChevronsUpDownIcon,
    PlusIcon,
} from "lucide-react";
import { useQueryState } from "nuqs";
import { cn } from "src/core/utils/components";

import {
    ProofFlows,
    SyncFromRepo,
    type ProofFlowRepoOption,
} from "../environments/[environmentId]/_components/proof-flows";

const EnvironmentSelect = ({
    environments,
    value,
    onChange,
}: {
    environments: RuntimeEnvironment[];
    value: string | undefined;
    onChange: (environmentId: string) => void;
}) => {
    const [open, setOpen] = useState(false);
    const current = environments.find((e) => e.environmentId === value);
    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    role="combobox"
                    aria-expanded={open}
                    aria-label="Environment"
                    className="border-card-lv3 bg-card-lv1 hover:bg-card-lv2 focus-visible:ring-ring flex h-10 w-80 items-center gap-2 rounded-xl border px-4 text-left text-sm transition-colors focus:outline-none focus-visible:ring-2">
                    <span className="min-w-0 flex-1 truncate">
                        {current
                            ? current.name || current.environmentId
                            : "Choose an environment"}
                    </span>
                    <ChevronsUpDownIcon
                        className="text-text-tertiary size-4 shrink-0"
                        aria-hidden
                    />
                </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-96 overflow-hidden p-0">
                <Command
                    filter={(_value, search, keywords) =>
                        (keywords ?? []).some((k) =>
                            k.toLowerCase().includes(search.toLowerCase()),
                        )
                            ? 1
                            : 0
                    }>
                    <CommandInput placeholder="Search environments…" />
                    <CommandList>
                        <CommandEmpty>No environment matches.</CommandEmpty>
                        <CommandGroup>
                            {environments.map((env) => {
                                const label = env.name || env.environmentId;
                                return (
                                    <CommandItem
                                        key={env.environmentId}
                                        value={env.environmentId}
                                        keywords={[
                                            label,
                                            env.repositoryName ?? "",
                                        ]}
                                        onSelect={() => {
                                            onChange(env.environmentId);
                                            setOpen(false);
                                        }}>
                                        <CheckIcon
                                            aria-hidden
                                            className={cn(
                                                "size-4 shrink-0",
                                                env.environmentId === value
                                                    ? "opacity-100"
                                                    : "opacity-0",
                                            )}
                                        />
                                        <div className="flex min-w-0 flex-1 flex-col">
                                            <span className="truncate">
                                                {label}
                                            </span>
                                            {env.repositoryName && (
                                                <span className="text-text-tertiary truncate font-mono text-[11px]">
                                                    {env.repositoryName}
                                                </span>
                                            )}
                                        </div>
                                    </CommandItem>
                                );
                            })}
                        </CommandGroup>
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
};

const FlowsRunBar = ({
    environmentId,
    canManage,
}: {
    environmentId: string;
    canManage: boolean;
}) => {
    const suiteQuery = useEnvironmentSuite(environmentId);
    const suite = suiteQuery.data;
    const update = useUpdateEnvironmentSettings();

    const [ciOn, setCiOn] = useState(suite?.ci.enabled ?? false);
    const [selectionOn, setSelectionOn] = useState(
        suite?.selection.enabled ?? true,
    );

    useEffect(() => {
        if (!suite) return;
        setCiOn(suite.ci.enabled);
        setSelectionOn(suite.selection.enabled);
    }, [suite]);

    if (!suite?.recipe) return null;

    const savePatch = (
        patch: { suiteSelection?: boolean; suiteCi?: boolean },
        rollback: () => void,
    ) => {
        update.mutate(
            { environmentId, ...patch },
            {
                onSuccess: () =>
                    toast({
                        variant: "success",
                        title: "Flows settings saved",
                        description: "Applies to the next pull request event.",
                    }),
                onError: (error) => {
                    rollback();
                    toast({
                        variant: "danger",
                        title: "Couldn't save Flows settings",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                            403: "Only the owner of the organization can change it.",
                        }),
                    });
                },
            },
        );
    };

    const toggleCi = (next: boolean) => {
        if (!canManage || update.isPending || next === ciOn) return;
        const prev = ciOn;
        setCiOn(next);
        savePatch({ suiteCi: next }, () => setCiOn(prev));
    };

    const toggleSelection = (next: boolean) => {
        if (!canManage || update.isPending || next === selectionOn) return;
        const prev = selectionOn;
        setSelectionOn(next);
        savePatch({ suiteSelection: next }, () => setSelectionOn(prev));
    };

    const runnerLabel =
        suite.recipe.runner === "cypress"
            ? "Cypress"
            : suite.recipe.runner === "playwright"
              ? "Playwright"
              : "Custom";

    return (
        <div
            aria-label="Flows run settings"
            className="border-card-lv3/60 bg-card-lv1 flex flex-wrap items-center justify-between gap-4 rounded-xl border px-4 py-3">
            <div className="flex flex-wrap items-center gap-6">
                <div className="flex items-center gap-2.5">
                    <Switch
                        id="flows-bar-ci"
                        size="sm"
                        checked={ciOn}
                        onCheckedChange={toggleCi}
                        disabled={!canManage || update.isPending}
                    />
                    <div className="flex flex-col">
                        <Label
                            htmlFor="flows-bar-ci"
                            className="cursor-pointer text-xs font-medium">
                            Run Flows on every PR
                        </Label>
                        <span className="text-text-tertiary text-[11px]">
                            Auto-run specs as a GitHub check
                        </span>
                    </div>
                </div>
                <div className="flex items-center gap-2.5">
                    <Switch
                        id="flows-bar-selection"
                        size="sm"
                        checked={selectionOn}
                        onCheckedChange={toggleSelection}
                        disabled={!canManage || update.isPending}
                    />
                    <div className="flex flex-col">
                        <Label
                            htmlFor="flows-bar-selection"
                            className="cursor-pointer text-xs font-medium">
                            Only affected specs
                        </Label>
                        <span className="text-text-tertiary text-[11px]">
                            Skip specs untouched by the PR
                        </span>
                    </div>
                </div>
            </div>
            <div className="flex items-center gap-3">
                <span className="text-text-tertiary text-xs">
                    Runner: {runnerLabel}
                    {suite.recipe.maxShards
                        ? ` · up to ${suite.recipe.maxShards} hosts`
                        : ""}
                </span>
                <NextLink
                    href={environmentHref(
                        environmentId,
                        ENVIRONMENT_SECTION.recipe,
                    )}
                    className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors">
                    Edit command
                    <ArrowUpRightIcon className="size-3.5" />
                </NextLink>
            </div>
        </div>
    );
};

export const ProofFlowsPage = () => {
    const environments = useRuntimeEnvironments();
    const canManage = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );
    const [selectedEnv, setSelectedEnv] = useQueryState("env");
    const [createOpen, setCreateOpen] = useState(false);

    const envList = environments.data ?? [];
    const activeEnv =
        envList.find((e) => e.environmentId === selectedEnv) ?? envList[0];

    useEffect(() => {
        if (!selectedEnv && activeEnv) {
            void setSelectedEnv(activeEnv.environmentId);
        }
    }, [selectedEnv, activeEnv, setSelectedEnv]);

    const repoOptions = useMemo<ProofFlowRepoOption[]>(() => {
        if (!activeEnv) return [];
        if (activeEnv.repositories && activeEnv.repositories.length > 0) {
            return activeEnv.repositories.map((r) => ({
                repositoryId: r.repositoryId,
                label: r.fullName || r.repositoryName || r.alias,
            }));
        }
        return activeEnv.repositoryId
            ? [
                  {
                      repositoryId: activeEnv.repositoryId,
                      label: activeEnv.repositoryName || activeEnv.repositoryId,
                  },
              ]
            : [];
    }, [activeEnv]);

    return (
        <Page.Root>
            <ProofHeader
                actions={
                    canManage && activeEnv ? (
                        <div className="flex gap-2">
                            <SyncFromRepo id={activeEnv.environmentId} />
                            <Button
                                variant="primary"
                                size="md"
                                onClick={() => setCreateOpen(true)}>
                                <PlusIcon className="size-4" />
                                New flow
                            </Button>
                        </div>
                    ) : undefined
                }
            />
            <Page.Content>
                {environments.isPending ? (
                    <div className="flex flex-col gap-4">
                        <Skeleton className="h-10 w-64 rounded-xl" />
                        <div className="grid gap-3 sm:grid-cols-3">
                            <Skeleton className="h-20 rounded-xl" />
                            <Skeleton className="h-20 rounded-xl" />
                            <Skeleton className="h-20 rounded-xl" />
                        </div>
                        <Skeleton className="h-56 w-full rounded-xl" />
                    </div>
                ) : environments.isError ? (
                    <RuntimeErrorState
                        title="Could not load Proof Flows"
                        onRetry={() => void environments.refetch()}
                    />
                ) : envList.length === 0 ? (
                    <RuntimeEmptyState title="No environment yet">
                        Proof Flows run inside a shared execution environment.
                        Set one up in{" "}
                        <NextLink
                            href="/runtime/environments"
                            className="text-primary-light underline-offset-2 hover:underline">
                            Environments
                        </NextLink>{" "}
                        first.
                    </RuntimeEmptyState>
                ) : (
                    <>
                        <div className="flex flex-wrap items-center gap-3">
                            <EnvironmentSelect
                                environments={envList}
                                value={activeEnv?.environmentId}
                                onChange={(id) => void setSelectedEnv(id)}
                            />
                            {activeEnv?.repositoryName && (
                                <span className="bg-card-lv2 text-text-secondary rounded-lg px-2.5 py-1 font-mono text-xs">
                                    {activeEnv.repositoryName}
                                </span>
                            )}
                        </div>

                        {activeEnv && (
                            <FlowsRunBar
                                environmentId={activeEnv.environmentId}
                                canManage={canManage}
                            />
                        )}

                        {activeEnv && (
                            <ProofFlows
                                id={activeEnv.environmentId}
                                manage={canManage}
                                repos={repoOptions}
                                createOpen={createOpen}
                                onCreateOpenChange={setCreateOpen}
                            />
                        )}
                    </>
                )}
            </Page.Content>
        </Page.Root>
    );
};
