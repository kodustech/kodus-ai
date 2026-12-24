"use client";

import { useEffect, useMemo, useState } from "react";
import NextLink from "next/link";
import {
    BlockerCard,
    type MachineSizeStep,
} from "@components/runtime/blocker-card";
import { flash, RuntimeDisclosure } from "@components/runtime/disclosure";
import { EgressApprovalsList } from "@components/runtime/egress-access";
import {
    RuntimeEmptyState,
    RuntimeErrorState,
} from "@components/runtime/empty-state";
import {
    EnvironmentSetupCard,
    SetupEnvironmentButton,
} from "@components/runtime/environment-setup";
import {
    InferredRecipe,
    RepositoryRecipe,
} from "@components/runtime/inferred-recipe";
import { KodyAttempts } from "@components/runtime/kody-attempts";
import { RuntimeSection } from "@components/runtime/section";
import { SimulateOnPastPrs } from "@components/runtime/simulate-on-past-prs";
import { Button, buttonVariants } from "@components/ui/button";
import { Heading } from "@components/ui/heading";
import { Link } from "@components/ui/link";
import { LinkTab, LinkTabs } from "@components/ui/link-tabs";
import { Page } from "@components/ui/page";
import { Skeleton } from "@components/ui/skeleton";
import { Switch } from "@components/ui/switch";
import {
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableRow,
} from "@components/ui/table";
import { toast } from "@components/ui/toaster/use-toast";
import {
    usePermission,
    usePermissionOnEvery,
} from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import type { RuntimeEnvironment } from "@services/runtime/contracts";
import { shortRepositoryName, shortSha } from "@services/runtime/format";
import {
    blockerAnchorId,
    groupBlockersBySignature,
    MACHINE_SIZE_SECTION_ID,
    splitBlockersByFrequency,
} from "@services/runtime/model/blockers";
import {
    ENVIRONMENT_SECTION,
    environmentNextStep,
    isEnvironmentBusy,
    isRunOnlyEnvironment,
} from "@services/runtime/model/environment";
import {
    environmentRepositoriesOf,
    repositoryIdsOfEnvironment,
} from "@services/runtime/model/environment-repositories";
import { setupTakeaway } from "@services/runtime/model/environment-sections";
import { machineSizeStepOf } from "@services/runtime/model/machine-size";
import {
    useEnvironmentBlockers,
    useEnvironmentLessons,
    useRuntimeEnvironment,
    useRuntimeEnvironments,
    useRuntimeSettings,
    useUpdateEnvironmentRepository,
} from "@services/runtime/queries";
import { decodeRouteParam } from "@services/runtime/route-params";
import {
    ActivityIcon,
    ArrowLeftIcon,
    ArrowUpRightIcon,
    CloudIcon,
    ExternalLinkIcon,
    ServerIcon,
} from "lucide-react";
import { parseAsStringLiteral, useQueryState } from "nuqs";
import { isSelfHosted } from "src/core/utils/self-hosted";

import { EnvironmentConfigurationPanels } from "./_components/configuration";
import { ApproveHostForm } from "./_components/egress-approval";
import { EnvironmentPreviewSection } from "./_components/environment-preview";
import { ForkPullRequestsSetting } from "./_components/fork-pull-requests";
import { PullRequestScopeSetting } from "./_components/pull-request-scope";
import { EnvironmentLessons } from "./_components/lessons";
import { MachineSizeSetting } from "./_components/machine-size";
import { EnvironmentNextStep } from "./_components/next-step";
import { EnvironmentRecipeEditor } from "./_components/recipe-editor";
import { EnvironmentRepositories } from "./_components/repositories";
import { WarmPool } from "./_components/warm-pool";

const EnvironmentPowerSection = ({
    environmentId,
    primaryRepositoryId,
    triggers,
    canManage,
}: {
    environmentId: string;
    primaryRepositoryId: string;
    triggers: boolean;
    canManage: boolean;
}) => {
    const update = useUpdateEnvironmentRepository();
    const enabled = update.isPending
        ? (update.variables?.triggers ?? triggers)
        : triggers;

    return (
        <RuntimeSection
            id="environment-status"
            title="Environment status"
            description="Control whether pull requests can boot this environment."
            aside={
                <NextLink
                    href={`/runtime/flows?env=${encodeURIComponent(environmentId)}&tab=settings`}
                    className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors">
                    Proof settings
                    <ArrowUpRightIcon className="size-3.5" />
                </NextLink>
            }>
            <div className="flex items-center justify-between gap-4">
                <div className="flex flex-col gap-0.5">
                    <span className="text-text-primary text-sm font-medium">
                        {enabled ? "On (boot on demand)" : "Off (paused)"}
                    </span>
                    <span className="text-text-tertiary text-xs">
                        {enabled
                            ? "Boots automatically when Proof Flows, Proof Agent, or Preview requests it."
                            : "Pull requests will not boot this environment until turned back on."}
                    </span>
                </div>
                <Switch
                    size="sm"
                    checked={enabled}
                    loading={update.isPending}
                    disabled={!canManage || update.isPending}
                    aria-label="Enable environment for pull requests"
                    onCheckedChange={(next) =>
                        update.mutate(
                            {
                                environmentId,
                                repositoryId: primaryRepositoryId,
                                triggers: next,
                            },
                            {
                                onSuccess: () =>
                                    toast({
                                        variant: "success",
                                        title: next
                                            ? "Environment enabled"
                                            : "Environment paused",
                                    }),
                                onError: () =>
                                    toast({
                                        variant: "danger",
                                        title: "Couldn't update environment status",
                                    }),
                            },
                        )
                    }
                />
            </div>
        </RuntimeSection>
    );
};

/** Screen 4's summary on the environment page: the blockers Kody hit, the frequent ones first. */
const BlockersSummary = ({
    environmentId,
    healthHref,
    canApply,
    blocked,
    setupInFlight = false,
    machineSize,
}: {
    environmentId: string;
    healthHref: string;
    canApply: boolean;
    /** The environment's size and the next one offered, for a fix that asks for a larger machine. */
    machineSize?: MachineSizeStep;
    /** The environment is blocked: the section stays, even empty, since the next step points here. */
    blocked: boolean;
    /** A setup is requested or running: a fix that asks for another one waits for it. */
    setupInFlight?: boolean;
}) => {
    const blockers = useEnvironmentBlockers(environmentId);
    const groups = useMemo(
        () => groupBlockersBySignature(blockers.data ?? []),
        [blockers.data],
    );
    // A blocker a later setup or Run cleared (the API marks it `fixed`) is history, not what to fix now.
    const open = groups.filter((g) => g.state !== "fixed");
    const fixed = groups.filter((g) => g.state === "fixed");
    const { frequent, occasional } = splitBlockersByFrequency(open);
    // Nothing to fix and nothing pointing here: no section.
    if (!blocked && !blockers.isLoading && !blockers.isError && !groups.length)
        return null;
    return (
        <RuntimeSection
            id={ENVIRONMENT_SECTION.blockers}
            title="Blockers"
            description="What stopped the app from booting or being tested, each with its fix. These are problems with the environment, not with the pull requests."
            aside={
                <NextLink
                    href={healthHref}
                    className="text-text-secondary hover:text-primary-light text-sm transition-colors hover:underline">
                    All blockers
                </NextLink>
            }>
            {blockers.isLoading ? (
                <Skeleton className="h-16 w-full" />
            ) : blockers.isError ? (
                <RuntimeErrorState
                    what="blockers"
                    error={blockers.error}
                    onRetry={() => blockers.refetch()}
                />
            ) : groups.length === 0 ? (
                <p className="text-text-secondary text-sm">
                    No blocker recorded yet: the last setup, below, says where
                    it stopped.
                </p>
            ) : (
                <div className="flex flex-col gap-4">
                    {open.length === 0 ? (
                        <p className="text-text-secondary text-sm">
                            No open blocker. What stopped the app before was
                            cleared by a later setup or Run.
                        </p>
                    ) : null}
                    {(
                        [
                            ["Seen 10+ times", frequent],
                            ["Seen fewer than 10 times", occasional],
                        ] as const
                    ).map(([label, list]) =>
                        list.length ? (
                            <div key={label} className="flex flex-col gap-2">
                                <span className="text-text-secondary text-xs font-medium">
                                    {label}
                                </span>
                                <div className="flex flex-col gap-3">
                                    {list.map((g) => (
                                        <BlockerCard
                                            key={g.signature}
                                            environmentId={environmentId}
                                            group={g}
                                            canApply={canApply}
                                            setupInFlight={setupInFlight}
                                            machineSize={machineSize}
                                            detailsHref={`${healthHref}#${blockerAnchorId(g.signature)}`}
                                        />
                                    ))}
                                </div>
                            </div>
                        ) : null,
                    )}
                    {fixed.length ? (
                        <RuntimeDisclosure
                            title={`Resolved (${fixed.length})`}
                            summary="Seen before a later setup or Run succeeded">
                            <ul className="flex flex-col gap-2">
                                {fixed.map((g) => (
                                    <li
                                        key={g.signature}
                                        className="text-text-secondary text-sm">
                                        <span className="text-text-primary">
                                            {g.title ?? g.signature}
                                        </span>
                                        {g.lastAt
                                            ? `, last seen ${new Date(g.lastAt).toLocaleString()}`
                                            : ""}
                                        {g.resolvedAt
                                            ? `, cleared ${new Date(g.resolvedAt).toLocaleString()}`
                                            : ""}
                                    </li>
                                ))}
                            </ul>
                        </RuntimeDisclosure>
                    ) : null}
                </div>
            )}
        </RuntimeSection>
    );
};

/** Shown only once Kody learned something: an empty "nothing learned" panel answers no question. */
const LessonsSection = ({
    environmentId,
    repositoryId,
    canManage,
}: {
    environmentId: string;
    repositoryId: string;
    canManage: boolean;
}) => {
    const lessons = useEnvironmentLessons(environmentId);
    if (!lessons.data?.length) return null;
    return (
        <RuntimeSection
            title="What Kody learned"
            description="Fixes that got a blocker past, proven by a clean setup right after. The next time the same blocker shows up, they are offered first.">
            <EnvironmentLessons
                environmentId={environmentId}
                repositoryId={repositoryId}
                canManage={canManage}
            />
        </RuntimeSection>
    );
};

/** Sections inside the folded settings a link can name: a blocker's "Change the machine size". */
const ADVANCED_SECTIONS = ["settings", "recipe", "preview"];

export const EnvironmentDetailPage = ({
    environmentId,
}: {
    environmentId: string;
}) => {
    const [tab, setTab] = useQueryState(
        "tab",
        parseAsStringLiteral([
            "configuration",
            "advanced",
        ] as const).withDefault("configuration"),
    );
    const [machineSaveTarget, setMachineSaveTarget] =
        useState<HTMLDivElement | null>(null);
    const environment = useRuntimeEnvironment(environmentId);
    const env = environment.data ?? undefined;
    const canManageRuntime = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );
    // Set up and simulate: the API checks every repository the system boots.
    const canEdit = usePermissionOnEvery(
        Action.Update,
        ResourceType.CodeReviewSettings,
        env ? repositoryIdsOfEnvironment(env) : [],
    );
    const canUpdateEnvironment = usePermission(
        Action.Update,
        ResourceType.RuntimeEnvironment,
        env?.repositoryId,
    );
    // The other systems a repository is part of, and the repositories that
    // can join: the same two lists the environments page reads, once each.
    const environments = useRuntimeEnvironments();
    // The owner may add workspace members or select a Git configuration source.
    const settings = useRuntimeSettings(canManageRuntime);
    const healthHref = `/runtime/environments/${encodeURIComponent(environmentId)}/health`;
    const loaded = !!env;
    // Historical anchors still select the settings tab that owns the section.
    useEffect(() => {
        if (!loaded) return;
        const openSection = () => {
            const id = decodeRouteParam(window.location.hash.slice(1));
            if (ADVANCED_SECTIONS.includes(id)) void setTab("advanced");
            else if (id === MACHINE_SIZE_SECTION_ID)
                void setTab("configuration");
        };
        openSection();
        window.addEventListener("hashchange", openSection);
        return () => window.removeEventListener("hashchange", openSection);
    }, [loaded, setTab]);
    useEffect(() => {
        if (!loaded) return;
        const target = document.getElementById(
            decodeRouteParam(window.location.hash.slice(1)),
        );
        if (!target) return;
        target.scrollIntoView?.({ behavior: "smooth" });
        flash(target);
    }, [loaded, tab]);

    if (environment.isLoading) {
        return (
            <Page.Root>
                <Page.Content>
                    <Skeleton className="h-10 w-80" />
                    <Skeleton className="h-64 w-full" />
                </Page.Content>
            </Page.Root>
        );
    }

    if (environment.isError || !env) {
        return (
            <Page.Root>
                <Page.Content>
                    {environment.isError ? (
                        <RuntimeErrorState
                            what="this environment"
                            error={environment.error}
                            onRetry={() => environment.refetch()}
                        />
                    ) : (
                        <RuntimeEmptyState title="Environment not found">
                            It may belong to another organization.{" "}
                            <NextLink
                                href="/runtime/environments"
                                className="text-primary-light hover:underline">
                                Back to environments
                            </NextLink>
                        </RuntimeEmptyState>
                    )}
                </Page.Content>
            </Page.Root>
        );
    }

    const others = environments.data ?? [];
    const step = environmentNextStep(env, others);
    // Known only from earlier Runs: no product row, so no setup, settings,
    // repositories or simulation (their routes answer 404).
    const runOnly = isRunOnlyEnvironment(env);
    // The next-step card shows whenever its step carries the setup: the header's button steps aside only then, so a
    // setup the API no longer waits for (with a record already) still has its "Set up again".
    const showNextStep =
        runOnly ||
        env.state === "blocked" ||
        isEnvironmentBusy(env) ||
        !env.setup ||
        step.action?.kind === "setup";
    const repositories = environmentRepositoriesOf(env);
    const setupRecipe = env.setup?.recipe;
    const primary = repositories.find((repo) => repo.role === "primary");
    const repositoryName = primary?.fullName;
    const recipeRef =
        canEdit && env.setup?.branch ? env.setup.branch : setupRecipe?.sha;
    const repositoryRecipeHref =
        setupRecipe?.state === "found" &&
        !setupRecipe.origin &&
        recipeRef &&
        repositoryName?.includes("/")
            ? `https://github.com/${repositoryName.split("/").map(encodeURIComponent).join("/")}/${canEdit && env.setup?.branch ? "edit" : "blob"}/${encodeURIComponent(recipeRef)}/${setupRecipe.path.split("/").map(encodeURIComponent).join("/")}`
            : undefined;
    // A Run boots from the last setup that finished ready: before one, there
    // is nothing to simulate and nothing to keep warm.
    const hasBake = env.setup?.state === "active" || !!env.setup?.lastActive;

    return (
        <Page.Root>
            <Page.Header sticky>
                <div className="flex flex-col gap-2">
                    <NextLink
                        href="/runtime/environments"
                        className="text-text-tertiary flex items-center gap-1 text-xs hover:underline">
                        <ArrowLeftIcon className="size-3" aria-hidden />{" "}
                        Environments
                    </NextLink>
                    <Heading variant="h1">
                        {env.name ||
                            shortRepositoryName(env.repositoryName) ||
                            env.repositoryId}
                    </Heading>
                    <p className="text-text-secondary flex flex-wrap items-center gap-2 text-sm">
                        {env.cellOwner === "customer" ? (
                            <>
                                <ServerIcon aria-hidden className="size-4" />{" "}
                                Your infrastructure
                            </>
                        ) : (
                            <>
                                <CloudIcon aria-hidden className="size-4" />{" "}
                                Kodus Cloud
                            </>
                        )}
                        <span aria-hidden>·</span>
                        {repositories.length}{" "}
                        {repositories.length === 1
                            ? "repository"
                            : "repositories"}
                    </p>
                </div>
                <Page.HeaderActions>
                    <div ref={setMachineSaveTarget} />
                    <Link href={healthHref} noHoverUnderline>
                        <Button
                            size="md"
                            variant="helper"
                            leftIcon={<ActivityIcon />}
                            decorative>
                            Health
                        </Button>
                    </Link>
                    {/* The next step carries the setup when it is the thing to do (its card then shows: showNextStep): one amber button, not two. */}
                    {!runOnly && step.action?.kind !== "setup" && (
                        <SetupEnvironmentButton
                            env={env}
                            size="md"
                            variant="helper"
                        />
                    )}
                </Page.HeaderActions>
            </Page.Header>

            <Page.Content>
                {showNextStep && (
                    <EnvironmentNextStep
                        env={env}
                        canSetUp={canEdit}
                        environments={others}
                    />
                )}
                {!runOnly && (
                    <>
                        <BlockersSummary
                            environmentId={env.environmentId}
                            healthHref={healthHref}
                            canApply={canManageRuntime && !runOnly}
                            blocked={env.state === "blocked"}
                            setupInFlight={isEnvironmentBusy(env)}
                            machineSize={machineSizeStepOf(
                                env.machineSize,
                                env.machineSizeOffer,
                            )}
                        />
                        <LinkTabs
                            aria-label="Environment settings"
                            className="shadow-none">
                            <LinkTab
                                href="?tab=configuration"
                                active={tab === "configuration"}
                                onClick={(event) => {
                                    event.preventDefault();
                                    void setTab("configuration");
                                }}>
                                Configuration
                            </LinkTab>
                            <LinkTab
                                href="?tab=advanced"
                                active={tab === "advanced"}
                                onClick={(event) => {
                                    event.preventDefault();
                                    void setTab("advanced");
                                }}>
                                Advanced
                            </LinkTab>
                        </LinkTabs>
                        <div
                            className={
                                tab === "configuration"
                                    ? "@container flex flex-col gap-4"
                                    : "hidden"
                            }>
                            <div className="grid items-start gap-4 @min-[62rem]:grid-cols-[minmax(0,1fr)_21rem]">
                                <div className="flex min-w-0 flex-col gap-4">
                                    {(() => {
                                        const primaryRepo =
                                            repositories.find(
                                                (r) => r.role === "primary",
                                            ) ?? repositories[0];
                                        if (!primaryRepo) return null;
                                        return (
                                            <EnvironmentPowerSection
                                                environmentId={
                                                    env.environmentId
                                                }
                                                primaryRepositoryId={
                                                    primaryRepo.repositoryId
                                                }
                                                triggers={primaryRepo.triggers}
                                                canManage={canManageRuntime}
                                            />
                                        );
                                    })()}
                                    {env.repositories && (
                                        <EnvironmentRepositories
                                            env={env}
                                            environments={others}
                                            connected={
                                                settings.data?.repositories
                                            }
                                            canManage={canManageRuntime}
                                        />
                                    )}
                                    <EnvironmentConfigurationPanels
                                        id={env.environmentId}
                                        canEdit={canUpdateEnvironment}
                                    />
                                    <details className="bg-card-lv1 rounded-xl p-4">
                                        <summary className="cursor-pointer font-medium">
                                            Environment configuration source
                                        </summary>
                                        <EnvironmentRecipeEditor
                                            key={
                                                env.recipe?.updatedAt ??
                                                env.setup?.recipe?.digest ??
                                                "empty"
                                            }
                                            env={env}
                                            canEdit={canUpdateEnvironment}
                                            canManage={canManageRuntime}
                                            connected={
                                                settings.data?.repositories
                                            }
                                        />
                                    </details>
                                </div>
                                {env.machineSize !== undefined && (
                                    <RuntimeSection
                                        id={MACHINE_SIZE_SECTION_ID}
                                        title="Machine size"
                                        description="Saving a new size sets the environment up on it.">
                                        <MachineSizeSetting
                                            key={env.machineSize ?? "default"}
                                            environmentId={env.environmentId}
                                            setting={env.machineSize}
                                            {...machineSizeState(env)}
                                            canEdit={canManageRuntime}
                                            saveTarget={machineSaveTarget}
                                            selfHosted={
                                                env.cellOwner === "customer"
                                            }
                                            offer={env.machineSizeOffer}
                                            setupAction={
                                                <SetupEnvironmentButton
                                                    env={env}
                                                />
                                            }
                                        />
                                    </RuntimeSection>
                                )}
                            </div>
                            <RuntimeDisclosure
                                id={ENVIRONMENT_SECTION.setup}
                                title="Last setup"
                                summary={setupTakeaway(env)}
                                defaultOpen={isEnvironmentBusy(env)}>
                                <EnvironmentSetupCard env={env} />
                                {repositories.some(
                                    (repo) => repo.lastSetupSha,
                                ) && (
                                    <TableContainer>
                                        <Table aria-label="Repository commits in the last setup">
                                            <TableBody>
                                                {repositories.map((repo) => (
                                                    <TableRow
                                                        key={repo.repositoryId}>
                                                        <TableCell>
                                                            {repo.fullName ||
                                                                repo.repositoryName}
                                                        </TableCell>
                                                        <TableCell>
                                                            {repo.lastSetupSha ? (
                                                                <code
                                                                    title={
                                                                        repo.lastSetupSha
                                                                    }>
                                                                    {shortSha(
                                                                        repo.lastSetupSha,
                                                                    )}
                                                                </code>
                                                            ) : (
                                                                <span className="text-text-tertiary">
                                                                    Not in the
                                                                    last setup
                                                                </span>
                                                            )}
                                                        </TableCell>
                                                    </TableRow>
                                                ))}
                                            </TableBody>
                                        </Table>
                                    </TableContainer>
                                )}
                                <KodyAttempts learn={env.setup?.learn} />
                            </RuntimeDisclosure>
                        </div>
                        {tab === "advanced" && (
                            <div
                                id={ENVIRONMENT_SECTION.settings}
                                className="flex flex-col gap-3">
                                <RuntimeDisclosure
                                    title="Outbound access"
                                    summary={`${env.egressApprovals?.length ?? 0} approved hosts for this environment`}>
                                    <EgressApprovalsList
                                        scopeId={env.environmentId}
                                        approvals={env.egressApprovals ?? []}
                                        canChange={canManageRuntime}
                                    />
                                    {canManageRuntime && (
                                        <ApproveHostForm
                                            environmentId={env.environmentId}
                                        />
                                    )}
                                </RuntimeDisclosure>
                                {isSelfHosted && env.pool && (
                                    <RuntimeDisclosure
                                        title="Machines kept ready"
                                        summary="Count, schedule and monthly budget">
                                        {hasBake ? (
                                            <WarmPool
                                                key={`${env.pool.setting ?? ""}:${JSON.stringify(env.pool.policy ?? null)}`}
                                                environmentId={
                                                    env.environmentId
                                                }
                                                pool={env.pool}
                                                canEdit={canManageRuntime}
                                                hasBake={hasBake}
                                                bootP50Ms={
                                                    env.metrics?.readyP50Ms
                                                }
                                            />
                                        ) : (
                                            <p className="text-text-secondary text-sm">
                                                Available after the first
                                                successful setup.
                                            </p>
                                        )}
                                    </RuntimeDisclosure>
                                )}
                                {env.scope !== undefined && (
                                    <RuntimeDisclosure
                                        title="Which pull requests"
                                        summary={
                                            env.scope
                                                ? "Only the pull requests its scope covers"
                                                : "Every pull request of the repository"
                                        }>
                                        <PullRequestScopeSetting
                                            key={JSON.stringify(env.scope)}
                                            environmentId={env.environmentId}
                                            environmentName={env.name ?? ""}
                                            scope={env.scope}
                                            canEdit={canManageRuntime}
                                        />
                                    </RuntimeDisclosure>
                                )}
                                {env.forkPullRequests !== undefined && (
                                    <RuntimeDisclosure
                                        title="Pull requests from forks"
                                        summary="Choose who can run code from forks">
                                        <ForkPullRequestsSetting
                                            key={env.forkPullRequests}
                                            environmentId={env.environmentId}
                                            setting={env.forkPullRequests}
                                            effective={
                                                env.effectiveForkPullRequests
                                            }
                                            canEdit={canManageRuntime}
                                        />
                                    </RuntimeDisclosure>
                                )}
                                <EnvironmentPreviewSection
                                    environmentId={env.environmentId}
                                    repositoryIds={repositoryIdsOfEnvironment(
                                        env,
                                    )}
                                    previewSecrets={env.previewSecrets}
                                />
                                {hasBake && !isEnvironmentBusy(env) && (
                                    <RuntimeDisclosure
                                        id={ENVIRONMENT_SECTION.simulation}
                                        title="Simulate on past PRs"
                                        summary="Run Proof on open or merged PRs without posting comments.">
                                        <SimulateOnPastPrs
                                            environmentId={env.environmentId}
                                            repositoryName={env.repositoryName}
                                            repositories={
                                                repositories.length > 1
                                                    ? repositories
                                                    : undefined
                                            }
                                            canEdit={canEdit}
                                        />
                                    </RuntimeDisclosure>
                                )}
                                <LessonsSection
                                    environmentId={env.environmentId}
                                    repositoryId={env.repositoryId}
                                    canManage={canManageRuntime && !runOnly}
                                />
                            </div>
                        )}
                    </>
                )}
                {runOnly && (
                    <>
                        <BlockersSummary
                            environmentId={env.environmentId}
                            healthHref={healthHref}
                            canApply={false}
                            blocked={env.state === "blocked"}
                        />
                        <InferredRecipe
                            env={env}
                            canPropose={false}
                            setupAction={<SetupEnvironmentButton env={env} />}
                        />
                        <RepositoryRecipe env={env} />
                        <RuntimeDisclosure
                            id={ENVIRONMENT_SECTION.setup}
                            title="Last setup"
                            summary={setupTakeaway(env)}
                            defaultOpen={isEnvironmentBusy(env)}>
                            <EnvironmentSetupCard env={env} />
                            <KodyAttempts learn={env.setup?.learn} />
                        </RuntimeDisclosure>
                        <LessonsSection
                            environmentId={env.environmentId}
                            repositoryId={env.repositoryId}
                            canManage={false}
                        />
                    </>
                )}
            </Page.Content>
        </Page.Root>
    );
};

/**
 * What the Machine size card says about the setups: the size Runs use now (the last active setup's: this one when it is
 * active, else the one it replaces), whether a setup is on its way and the size it boots at. `hasSetup` only once a setup
 * was active, so a first setup never reads as "runs on".
 */
function machineSizeState(env: RuntimeEnvironment) {
    const setup = env.setup;
    const runningAt =
        setup?.state === "active"
            ? (setup.machineSize ?? null)
            : setup?.servingMachineSize;
    return {
        runningAt,
        hasSetup: runningAt !== undefined,
        setupRunning: isEnvironmentBusy(env),
        ...(setup?.state === "setting_up"
            ? { setupTarget: setup.machineSize ?? null }
            : {}),
    };
}
