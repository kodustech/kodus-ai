"use client";

import { useEffect, useMemo, useState } from "react";
import NextLink from "next/link";
import {
    RuntimeEmptyState,
    RuntimeErrorState,
} from "@components/runtime/empty-state";
import { ProofHeader } from "@components/runtime/proof-header";
import { RuntimeSection } from "@components/runtime/section";
import { StatusChip } from "@components/runtime/status-chip";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@components/ui/command";
import { Label } from "@components/ui/label";
import { LinkTab, LinkTabs } from "@components/ui/link-tabs";
import { Page } from "@components/ui/page";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@components/ui/popover";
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
import type { SuiteCiEvent, SuiteCiPolicy } from "@libs/runtime/contracts/suite-ci-events";
import type {
    CatalogPage,
    SuiteRunHistoryItem,
} from "@libs/runtime/contracts/views/proof-flows";
import {
    createOrUpdateCodeReviewParameter,
    getFormattedCodeReviewParameterNoCache,
} from "@services/parameters/fetch";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { suiteCatalogRequest } from "@services/runtime/api";
import type {
    RuntimeEnvironment,
    RuntimeRepositorySettings,
    RuntimeWhoCanAsk,
} from "@services/runtime/contracts";
import { formatDurationMs, shortSha } from "@services/runtime/format";
import { WHO_CAN_ASK_OPTIONS } from "@services/runtime/labels";
import {
    ENVIRONMENT_SECTION,
    environmentHref,
} from "@services/runtime/model/environment";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import {
    useEnvironmentSuite,
    useRuntimeEnvironments,
    useRuntimeSettings,
    useUpdateEnvironmentSettings,
    useUpdateRuntimeRepositorySettings,
} from "@services/runtime/queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
    ArrowUpRightIcon,
    CheckIcon,
    ChevronsUpDownIcon,
} from "lucide-react";
import { parseAsStringLiteral, useQueryState } from "nuqs";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { cn } from "src/core/utils/components";

import { SuiteCiEvents } from "../_components/suite-ci-events";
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

type ProofAgentMode = "off" | "manual" | "risk" | "automatic";

const PROOF_AGENT_MODES: ReadonlyArray<{
    value: ProofAgentMode;
    label: string;
    hint: string;
}> = [
    {
        value: "off",
        label: "Off",
        hint: "Proof Agent never runs automatically or on request.",
    },
    {
        value: "manual",
        label: "On request",
        hint: "Runs only when someone comments @kody proof on a PR.",
    },
    {
        value: "risk",
        label: "When risk is found",
        hint: "Runs automatically when Code Review flags risk; otherwise on @kody proof.",
    },
    {
        value: "automatic",
        label: "Every PR",
        hint: "Runs automatically on every eligible pull request.",
    },
];

const ProofAgentPolicyForm = ({
    repositoryId,
    repository,
}: {
    repositoryId: string;
    repository?: RuntimeRepositorySettings;
}) => {
    const { teamId } = useSelectedTeamId();
    const queryClient = useQueryClient();
    const updateRepoSettings = useUpdateRuntimeRepositorySettings();
    const canEdit = usePermission(
        Action.Update,
        ResourceType.CodeReviewSettings,
        repositoryId,
    );

    const paramQuery = useQuery({
        queryKey: ["proof-agent-policy", teamId, repositoryId],
        enabled: !!teamId,
        queryFn: () =>
            getFormattedCodeReviewParameterNoCache(teamId, {
                includeFileOverlay: false,
            }),
    });

    const resolvedMode: ProofAgentMode = useMemo(() => {
        const cfg = paramQuery.data?.configValue;
        const repoEntry = cfg?.repositories?.find(
            (r) => String(r.id) === String(repositoryId),
        );
        const repoConfigs = repoEntry?.configs;
        const globalConfigs = cfg?.configs;
        const mode = (repoConfigs?.runtimePolicy?.mode?.value ??
            globalConfigs?.runtimePolicy?.mode?.value) as
            | ProofAgentMode
            | undefined;
        if (mode) return mode;
        const enabled =
            repoConfigs?.runtimeEnabled?.value ??
            globalConfigs?.runtimeEnabled?.value;
        if (enabled === true) return "manual";
        if (enabled === false) return "off";
        if (repository?.mode && repository.mode !== "off") return "manual";
        return "off";
    }, [paramQuery.data, repositoryId, repository?.mode]);

    const [optimisticMode, setOptimisticMode] = useState<ProofAgentMode | null>(
        null,
    );
    const activeMode = optimisticMode ?? resolvedMode;

    const savePolicyMode = useMutation({
        mutationFn: async (next: ProofAgentMode) => {
            if (!teamId) throw new Error("No team selected");
            await createOrUpdateCodeReviewParameter(
                {
                    runtimeEnabled: next !== "off",
                    runtimePolicy: { mode: next },
                },
                teamId,
                repositoryId,
            );
        },
        onSuccess: async (_data, next) => {
            await queryClient.invalidateQueries({
                queryKey: ["proof-agent-policy", teamId, repositoryId],
            });
            setOptimisticMode(null);
            toast({
                variant: "success",
                title: "Proof Agent updated",
                description:
                    PROOF_AGENT_MODES.find((m) => m.value === next)?.label ??
                    next,
            });
        },
        onError: () => {
            setOptimisticMode(null);
            toast({
                variant: "danger",
                title: "Couldn't save Proof Agent setting",
                description: "Try again in a moment.",
            });
        },
    });

    const agentPrs =
        updateRepoSettings.isPending &&
        updateRepoSettings.variables?.runOnAgentPullRequests !== undefined
            ? updateRepoSettings.variables.runOnAgentPullRequests
            : (repository?.runOnAgentPullRequests ?? false);
    const newPushes =
        updateRepoSettings.isPending &&
        updateRepoSettings.variables?.runOnNewPushes !== undefined
            ? updateRepoSettings.variables.runOnNewPushes
            : (repository?.runOnNewPushes ?? false);
    const whoCanAsk: RuntimeWhoCanAsk =
        updateRepoSettings.isPending &&
        updateRepoSettings.variables?.whoCanAsk !== undefined
            ? updateRepoSettings.variables.whoCanAsk
            : (repository?.whoCanAsk ?? "writers");

    const patchRepoSetting = (
        patch: Partial<
            Pick<
                RuntimeRepositorySettings,
                "runOnAgentPullRequests" | "runOnNewPushes" | "whoCanAsk"
            >
        >,
    ) => {
        updateRepoSettings.mutate(
            {
                repositoryId,
                mode:
                    repository?.mode && repository.mode !== "off"
                        ? repository.mode
                        : "on_request",
                whoCanAsk,
                runOnAgentPullRequests: agentPrs,
                runOnNewPushes: newPushes,
                rules: repository?.rules ?? [],
                ...patch,
            },
            {
                onSuccess: () =>
                    toast({
                        variant: "success",
                        title: "Proof Agent settings saved",
                    }),
                onError: (error) =>
                    toast({
                        variant: "danger",
                        title: "Couldn't save Proof Agent settings",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                        }),
                    }),
            },
        );
    };

    const currentHint =
        PROOF_AGENT_MODES.find((m) => m.value === activeMode)?.hint ?? "";

    return (
        <div className="divide-card-lv3/40 flex flex-col divide-y">
            <div className="flex flex-wrap items-center justify-between gap-4 pb-3.5">
                <div className="flex flex-col gap-0.5">
                    <span className="text-text-primary text-sm font-medium">
                        When it runs
                    </span>
                    <span className="text-text-tertiary text-xs">
                        {currentHint}
                    </span>
                </div>
                <div
                    role="radiogroup"
                    aria-label="When Proof Agent runs"
                    className="bg-card-lv2 inline-flex flex-wrap rounded-lg p-0.5 text-xs">
                    {PROOF_AGENT_MODES.map((option) => {
                        const selected = activeMode === option.value;
                        return (
                            <button
                                key={option.value}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                disabled={
                                    !canEdit ||
                                    savePolicyMode.isPending ||
                                    paramQuery.isLoading
                                }
                                onClick={() => {
                                    if (
                                        !canEdit ||
                                        savePolicyMode.isPending ||
                                        option.value === activeMode
                                    )
                                        return;
                                    setOptimisticMode(option.value);
                                    savePolicyMode.mutate(option.value);
                                }}
                                className={cn(
                                    "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                                    selected
                                        ? "bg-card-lv1 text-text-primary shadow-xs"
                                        : "text-text-secondary hover:text-text-primary",
                                )}>
                                {option.label}
                            </button>
                        );
                    })}
                </div>
            </div>

            {activeMode !== "off" && (
                <>
                    <div className="flex items-center justify-between gap-4 py-3.5">
                        <div className="flex flex-col gap-0.5">
                            <Label
                                htmlFor="proof-agent-coding-agents"
                                className="cursor-pointer text-sm font-medium">
                                Also run on PRs opened by coding agents
                            </Label>
                            <span className="text-text-tertiary text-xs">
                                Claude Code, Codex, Devin and other bot authors.
                            </span>
                        </div>
                        <Switch
                            id="proof-agent-coding-agents"
                            size="sm"
                            checked={agentPrs}
                            disabled={!canEdit || updateRepoSettings.isPending}
                            onCheckedChange={(checked) =>
                                patchRepoSetting({
                                    runOnAgentPullRequests: checked,
                                })
                            }
                        />
                    </div>

                    <div className="flex items-center justify-between gap-4 py-3.5">
                        <div className="flex flex-col gap-0.5">
                            <Label
                                htmlFor="proof-agent-new-pushes"
                                className="cursor-pointer text-sm font-medium">
                                Run again on new pushes
                            </Label>
                            <span className="text-text-tertiary text-xs">
                                Off: runs once when the PR opens or is
                                requested.
                            </span>
                        </div>
                        <Switch
                            id="proof-agent-new-pushes"
                            size="sm"
                            checked={newPushes}
                            disabled={!canEdit || updateRepoSettings.isPending}
                            onCheckedChange={(checked) =>
                                patchRepoSetting({ runOnNewPushes: checked })
                            }
                        />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-4 pt-3.5">
                        <div className="flex flex-col gap-0.5">
                            <Label
                                htmlFor="proof-agent-who-can-ask"
                                className="text-sm font-medium">
                                Who may ask{" "}
                                <code className="text-xs">@kody proof</code>
                            </Label>
                            <span className="text-text-tertiary text-xs">
                                Controls who can manually trigger Proof via PR
                                comment.
                            </span>
                        </div>
                        <Select
                            value={whoCanAsk}
                            disabled={!canEdit || updateRepoSettings.isPending}
                            onValueChange={(value) =>
                                patchRepoSetting({
                                    whoCanAsk: value as RuntimeWhoCanAsk,
                                })
                            }>
                            <SelectTrigger
                                id="proof-agent-who-can-ask"
                                className="w-56">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {WHO_CAN_ASK_OPTIONS.map((option) => (
                                    <SelectItem
                                        key={option.value}
                                        value={option.value}>
                                        {option.label}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                </>
            )}
        </div>
    );
};

const ProofSettingsTab = ({
    environmentId,
    repositoryId,
    canManage,
}: {
    environmentId: string;
    repositoryId?: string;
    canManage: boolean;
}) => {
    const suiteQuery = useEnvironmentSuite(environmentId);
    const suite = suiteQuery.data;
    const update = useUpdateEnvironmentSettings();
    const runtimeSettings = useRuntimeSettings();

    const [ciOn, setCiOn] = useState(suite?.ci.enabled ?? false);
    const [selectionOn, setSelectionOn] = useState(
        suite?.selection.enabled ?? true,
    );

    useEffect(() => {
        if (!suite) return;
        setCiOn(suite.ci.enabled);
        setSelectionOn(suite.selection.enabled);
    }, [suite]);

    const savePatch = (
        patch: {
            suiteSelection?: boolean;
            suiteCi?: boolean;
            suiteCiEvents?: SuiteCiEvent[];
            suiteCiPolicy?: SuiteCiPolicy | null;
        },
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
        suite?.recipe?.runner === "cypress"
            ? "Cypress"
            : suite?.recipe?.runner === "playwright"
              ? "Playwright"
              : "Custom";

    const repoSettings = repositoryId
        ? runtimeSettings.data?.repositories.find(
              (r) => r.repositoryId === repositoryId,
          )
        : undefined;

    return (
        <div className="flex flex-col gap-5">
            <RuntimeSection
                id="proof-flows-routing"
                title="Proof Flows (E2E suite)"
                description="Decide when this environment's test suite runs on pull requests."
                aside={
                    <NextLink
                        href={environmentHref(
                            environmentId,
                            ENVIRONMENT_SECTION.recipe,
                        )}
                        className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors">
                        Environment &amp; recipe
                        <ArrowUpRightIcon className="size-3.5" />
                    </NextLink>
                }>
                {suiteQuery.isPending ? (
                    <Skeleton className="h-20 w-full rounded-xl" />
                ) : !suite?.recipe ? (
                    <p className="text-text-secondary text-sm">
                        No suite command configured in this environment&apos;s
                        recipe yet.
                    </p>
                ) : (
                    <div className="divide-card-lv3/40 flex flex-col divide-y">
                        <div className="flex items-center justify-between gap-4 py-3 first:pt-0">
                            <div className="flex flex-col gap-0.5">
                                <Label
                                    htmlFor="flows-settings-ci"
                                    className="cursor-pointer text-sm font-medium">
                                    Run Flows automatically
                                </Label>
                                <span className="text-text-tertiary text-xs">
                                    Automatically run specs as a GitHub check on
                                    pull requests.
                                </span>
                            </div>
                            <Switch
                                id="flows-settings-ci"
                                size="sm"
                                checked={ciOn}
                                onCheckedChange={toggleCi}
                                disabled={!canManage || update.isPending}
                            />
                        </div>
                        {ciOn && (
                            <SuiteCiEvents
                                key={JSON.stringify([
                                    environmentId,
                                    suite.ci.events, suite.ci.policy,
                                ])}
                                events={suite.ci.events}
                                github={suite.ci.github}
                                policy={suite.ci.policy}
                                disabled={!canManage || update.isPending}
                                savePatch={savePatch}
                            />
                        )}
                        <div className="flex items-center justify-between gap-4 py-3">
                            <div className="flex flex-col gap-0.5">
                                <Label
                                    htmlFor="flows-settings-selection"
                                    className="cursor-pointer text-sm font-medium">
                                    Only affected specs
                                </Label>
                                <span className="text-text-tertiary text-xs">
                                    Skip specs untouched by the PR diff using
                                    the 24h main baseline.
                                </span>
                            </div>
                            <Switch
                                id="flows-settings-selection"
                                size="sm"
                                checked={selectionOn}
                                onCheckedChange={toggleSelection}
                                disabled={!canManage || update.isPending}
                            />
                        </div>
                        <div className="text-text-tertiary flex flex-wrap items-center justify-between gap-2 pt-3 text-xs">
                            <span>
                                Runner: {runnerLabel}
                                {suite.recipe.maxShards
                                    ? ` · up to ${suite.recipe.maxShards} shards`
                                    : ""}
                            </span>
                            <span>
                                Manual trigger: <code>@kody proof</code>
                            </span>
                        </div>
                    </div>
                )}
            </RuntimeSection>

            <RuntimeSection
                id="proof-agent-routing"
                title="Proof Agent"
                description="Choose when Kody's AI agent boots this environment to verify PR changes beyond your existing test suite.">
                {!repositoryId ? (
                    <p className="text-text-secondary text-sm">
                        Select an environment linked to a repository to
                        configure Proof Agent rules.
                    </p>
                ) : runtimeSettings.isPending ? (
                    <Skeleton className="h-28 w-full rounded-xl" />
                ) : runtimeSettings.isError || !runtimeSettings.data ? (
                    <RuntimeErrorState
                        title="Could not load Proof Agent settings"
                        onRetry={() => void runtimeSettings.refetch()}
                    />
                ) : (
                    <ProofAgentPolicyForm
                        key={JSON.stringify([repositoryId, repoSettings])}
                        repositoryId={repositoryId}
                        repository={repoSettings}
                    />
                )}
            </RuntimeSection>
        </div>
    );
};

type RunModeFilter = "all" | "baseline" | "ci";

const RUN_MODE_LABELS: Record<string, string> = {
    baseline: "Main baseline",
    ci: "PR check",
    shadow: "Audit",
};

const runTone = (
    state: string,
): "success" | "danger" | "warning" | "neutral" => {
    if (state === "passed") return "success";
    if (state === "failed") return "danger";
    if (state === "running" || state === "requested") return "warning";
    return "neutral";
};

const SuiteRunsHistory = ({ environmentId }: { environmentId: string }) => {
    const [modeFilter, setModeFilter] = useState<RunModeFilter>("all");
    const runsQuery = useQuery({
        queryKey: ["runtime", "suite-runs", environmentId, modeFilter],
        queryFn: () =>
            suiteCatalogRequest<CatalogPage<SuiteRunHistoryItem>>(
                environmentId,
                modeFilter === "all"
                    ? "runs?limit=30&offset=0"
                    : `runs?limit=30&offset=0&mode=${modeFilter}`,
            ),
    });

    const items = runsQuery.data?.items ?? [];

    return (
        <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="bg-card-lv2 inline-flex rounded-lg p-0.5 text-xs">
                    {(
                        [
                            ["all", "All runs"],
                            ["baseline", "Main baselines (24h)"],
                            ["ci", "PR checks"],
                        ] as const
                    ).map(([value, label]) => (
                        <button
                            key={value}
                            type="button"
                            onClick={() => setModeFilter(value)}
                            className={cn(
                                "cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors",
                                modeFilter === value
                                    ? "bg-card-lv1 text-text-primary shadow-xs"
                                    : "text-text-secondary hover:text-text-primary",
                            )}>
                            {label}
                        </button>
                    ))}
                </div>
                {runsQuery.data && (
                    <span className="text-text-tertiary text-xs">
                        {runsQuery.data.total}{" "}
                        {runsQuery.data.total === 1 ? "run" : "runs"}
                    </span>
                )}
            </div>

            {runsQuery.isPending ? (
                <div className="flex flex-col gap-2">
                    <Skeleton className="h-11 w-full rounded-lg" />
                    <Skeleton className="h-11 w-full rounded-lg" />
                    <Skeleton className="h-11 w-full rounded-lg" />
                </div>
            ) : runsQuery.isError ? (
                <RuntimeErrorState
                    title="Could not load suite runs"
                    onRetry={() => void runsQuery.refetch()}
                />
            ) : items.length === 0 ? (
                <RuntimeEmptyState title="No runs yet">
                    Main baselines run automatically every 24h when new commits
                    land on the default branch.
                </RuntimeEmptyState>
            ) : (
                <TableContainer>
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Trigger</TableHead>
                                <TableHead>Commit</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead>Specs</TableHead>
                                <TableHead>Shards</TableHead>
                                <TableHead>Duration</TableHead>
                                <TableHead className="text-right">
                                    Started
                                </TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {items.map((run) => {
                                const durationMs =
                                    run.finishedAt && run.requestedAt
                                        ? Date.parse(run.finishedAt) -
                                          Date.parse(run.requestedAt)
                                        : null;
                                return (
                                    <TableRow key={run.suiteRunId}>
                                        <TableCell>
                                            <span className="text-text-primary text-xs font-medium">
                                                {run.prNumber
                                                    ? `PR #${run.prNumber}`
                                                    : (RUN_MODE_LABELS[
                                                          run.mode
                                                      ] ?? run.mode)}
                                            </span>
                                        </TableCell>
                                        <TableCell>
                                            <code className="text-text-secondary font-mono text-xs">
                                                {shortSha(
                                                    run.prSha || run.mainSha,
                                                )}
                                            </code>
                                        </TableCell>
                                        <TableCell>
                                            <StatusChip
                                                tone={runTone(run.state)}>
                                                {run.state}
                                            </StatusChip>
                                        </TableCell>
                                        <TableCell>
                                            <span className="text-text-secondary text-xs">
                                                <span className="text-success font-medium">
                                                    {run.passed} passed
                                                </span>
                                                {run.failed > 0 && (
                                                    <>
                                                        {" · "}
                                                        <span className="text-danger font-medium">
                                                            {run.failed} failed
                                                        </span>
                                                    </>
                                                )}
                                                {run.notRun > 0 && (
                                                    <>
                                                        {" · "}
                                                        <span>
                                                            {run.notRun} not run
                                                        </span>
                                                    </>
                                                )}
                                            </span>
                                        </TableCell>
                                        <TableCell>
                                            <span className="text-text-secondary text-xs">
                                                {run.shards || "—"}
                                            </span>
                                        </TableCell>
                                        <TableCell>
                                            <span className="text-text-secondary font-mono text-xs">
                                                {durationMs !== null &&
                                                durationMs >= 0
                                                    ? formatDurationMs(
                                                          durationMs,
                                                      )
                                                    : "In progress"}
                                            </span>
                                        </TableCell>
                                        <TableCell className="text-right">
                                            <span className="text-text-tertiary text-xs">
                                                {new Date(
                                                    run.requestedAt,
                                                ).toLocaleString()}
                                            </span>
                                        </TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                </TableContainer>
            )}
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
    const [tab, setTab] = useQueryState(
        "tab",
        parseAsStringLiteral(["flows", "runs", "settings"] as const).withDefault(
            "flows",
        ),
    );

    const envList = environments.data ?? [];
    const activeEnv =
        envList.find((e) => e.environmentId === selectedEnv) ?? envList[0];
    const activeEnvId = activeEnv?.environmentId ?? selectedEnv ?? undefined;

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

    const showInitialSkeleton = environments.isPending && !activeEnvId;
    const showEmptyState = !environments.isPending && envList.length === 0;

    return (
        <Page.Root>
            <ProofHeader
                actions={
                    canManage && activeEnvId ? (
                        <SyncFromRepo id={activeEnvId} />
                    ) : undefined
                }
            />
            <Page.Content>
                {showInitialSkeleton ? (
                    <div className="flex flex-col gap-4">
                        <Skeleton className="h-10 w-64 rounded-xl" />
                        <Skeleton className="h-56 w-full rounded-xl" />
                    </div>
                ) : environments.isError ? (
                    <RuntimeErrorState
                        title="Could not load Proof Flows"
                        onRetry={() => void environments.refetch()}
                    />
                ) : showEmptyState ? (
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
                            {environments.isPending ? (
                                <Skeleton className="h-10 w-80 rounded-xl" />
                            ) : (
                                <EnvironmentSelect
                                    environments={envList}
                                    value={activeEnvId}
                                    onChange={(id) => void setSelectedEnv(id)}
                                />
                            )}
                            {activeEnv?.repositoryName && (
                                <span className="bg-card-lv2 text-text-secondary rounded-lg px-2.5 py-1 font-mono text-xs">
                                    {activeEnv.repositoryName}
                                </span>
                            )}
                        </div>

                        <LinkTabs
                            aria-label="Proof Flows views"
                            className="shadow-none">
                            <LinkTab
                                href="?tab=flows"
                                active={tab === "flows"}
                                onClick={(event) => {
                                    event.preventDefault();
                                    void setTab("flows");
                                }}>
                                Flows &amp; Specs
                            </LinkTab>
                            <LinkTab
                                href="?tab=runs"
                                active={tab === "runs"}
                                onClick={(event) => {
                                    event.preventDefault();
                                    void setTab("runs");
                                }}>
                                Runs
                            </LinkTab>
                            <LinkTab
                                href="?tab=settings"
                                active={tab === "settings"}
                                onClick={(event) => {
                                    event.preventDefault();
                                    void setTab("settings");
                                }}>
                                Settings
                            </LinkTab>
                        </LinkTabs>

                        {activeEnvId && tab === "flows" && (
                            <ProofFlows
                                id={activeEnvId}
                                manage={canManage}
                                repos={repoOptions}
                                hideSync
                            />
                        )}
                        {activeEnvId && tab === "runs" && (
                            <SuiteRunsHistory environmentId={activeEnvId} />
                        )}
                        {activeEnvId && tab === "settings" && (
                            <ProofSettingsTab
                                environmentId={activeEnvId}
                                repositoryId={activeEnv?.repositoryId}
                                canManage={canManage}
                            />
                        )}
                    </>
                )}
            </Page.Content>
        </Page.Root>
    );
};
