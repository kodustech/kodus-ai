"use client";

import NextLink from "next/link";
import {
    RuntimeEmptyState,
    RuntimeErrorState,
} from "@components/runtime/empty-state";
import { RelativeTime } from "@components/runtime/relative-time";
import { RuntimeHeader } from "@components/runtime/runtime-header";
import { RuntimeSection } from "@components/runtime/section";
import { StatusChip } from "@components/runtime/status-chip";
import { Button } from "@components/ui/button";
import { Page } from "@components/ui/page";
import { Skeleton } from "@components/ui/skeleton";
import {
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableHeader,
    TableRow,
} from "@components/ui/table";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    cellOwnerLabel,
    cellStatusLabel,
    cellStatusTone,
} from "@services/runtime/labels";
import { CELLS_SECTION_ID } from "@services/runtime/model/blockers";
import {
    firstReadyEnvironment,
    ONBOARDING_MAX_ENVIRONMENTS,
    onboardingState,
} from "@services/runtime/model/onboarding";
import {
    useRuntimeCells,
    useRuntimeEnvironments,
    useRuntimeRuns,
    useRuntimeSettings,
} from "@services/runtime/queries";

import { PlusIcon } from "lucide-react";

import { AgentPromptHint } from "./_components/agent-prompt-hint";
import { ConnectCell, RevokeCell } from "./_components/cell-actions";
import { EnvironmentsTable } from "./_components/environments-table";
import { FirstRun } from "./_components/first-run";

/** The managed fleet's entry carries no region or heartbeat: the API keeps per-cell data of shared machines in. */
const isManaged = (cell: { owner: string }) => cell.owner === "kodus";

const CellsSection = () => {
    const cells = useRuntimeCells();
    const customerCells = cells.data?.filter((cell) => !isManaged(cell)) ?? [];
    if (customerCells.length === 0) return null;
    return (
        <RuntimeSection id={CELLS_SECTION_ID} title="Own hosts">
            <TableContainer>
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead>Host</TableHead>
                            <TableHead>Owner</TableHead>
                            <TableHead>Status</TableHead>
                            <TableHead>Region</TableHead>
                            <TableHead>Last heartbeat</TableHead>
                            <TableHead>
                                <span className="sr-only">Actions</span>
                            </TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {customerCells.map((cell) => (
                            <TableRow key={cell.cellId}>
                                <TableCell
                                    className={
                                        cell.name
                                            ? "text-sm"
                                            : "font-mono text-xs"
                                    }>
                                    {cell.name ?? cell.cellId}
                                </TableCell>
                                <TableCell>
                                    {cellOwnerLabel(cell.owner)}
                                </TableCell>
                                <TableCell>
                                    <StatusChip
                                        tone={cellStatusTone(cell.status)}>
                                        {cellStatusLabel(cell.status)}
                                    </StatusChip>
                                </TableCell>
                                <TableCell>
                                    {cell.region ?? "Not reported"}
                                </TableCell>
                                <TableCell>
                                    <RelativeTime at={cell.lastHeartbeatAt} />
                                </TableCell>
                                <TableCell className="text-right">
                                    <RevokeCell cell={cell} />
                                </TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </TableContainer>
            <ConnectCell />
        </RuntimeSection>
    );
};

export const EnvironmentsPage = () => {
    const environments = useRuntimeEnvironments();
    const settings = useRuntimeSettings();
    const canCreate = usePermission(
        Action.Update,
        ResourceType.CodeReviewSettings,
    );
    // Cells, stop and egress approvals: GET/POST /runtime/cells is for the
    // org owner on the API (checkRole OWNER); Manage on RuntimeEnvironment is
    // the same set of people in ROLE_POLICIES.
    const canManageRuntime = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );

    // The first-run guide (model/onboarding.ts): only needed when there's 0 or 1
    // environment with no recent runs — avoids a blocking waterfall on ready stacks.
    const envs = environments.data ?? [];
    const ready =
        envs.length > 0 &&
        envs.length < ONBOARDING_MAX_ENVIRONMENTS &&
        envs.every((e) => (e.metrics?.runs7d ?? 0) === 0)
            ? firstReadyEnvironment(envs)
            : undefined;
    const readyRuns = useRuntimeRuns({
        repositoryId: ready?.repositoryId,
        limit: 1,
    });
    const onboarding =
        environments.isSuccess && envs.length <= 1
            ? onboardingState(
                  envs,
                  readyRuns.isSuccess ? readyRuns.data.length > 0 : undefined,
              )
            : undefined;
    // During the guide the cells are noise, unless the setup waits on one.
    const showCells =
        canManageRuntime &&
        (!onboarding ||
            onboarding.environment?.setup?.blockers?.[0]?.kind ===
                "cell_unavailable");

    return (
        <Page.Root>
            <RuntimeHeader />
            <Page.Content>
                <div className="-mt-2 flex flex-wrap items-center justify-between gap-3">
                    <p className="text-text-secondary max-w-3xl text-sm">
                        {envs.length > 0
                            ? "Isolated environments Kody boots to verify pull requests and run scans."
                            : onboarding
                              ? "An environment groups the repositories Kody starts together to test their pull requests."
                              : canCreate
                                ? "Create an environment to group repositories and store the setup recipe directly in Kodus."
                                : "An environment groups the repositories Kody starts together. Someone who can edit repository settings sets them up here."}
                    </p>
                    {canCreate && (
                        <NextLink href="/runtime/environments/new">
                            <Button
                                type="button"
                                size="md"
                                variant="primary"
                                leftIcon={<PlusIcon />}
                                decorative>
                                New environment
                            </Button>
                        </NextLink>
                    )}
                </div>
                {canCreate && !onboarding && envs.length === 0 && (
                    <AgentPromptHint />
                )}

                {environments.isLoading ||
                (envs.length === 0 && settings.isLoading) ? (
                    <Skeleton className="h-48 w-full" />
                ) : environments.isError ? (
                    <RuntimeErrorState
                        what="environments"
                        error={environments.error}
                        onRetry={() => environments.refetch()}
                    />
                ) : !environments.data?.length &&
                  !settings.data?.repositories?.length ? (
                    <RuntimeEmptyState title="No repositories yet">
                        Connect a repository in the Git settings; it shows up
                        here to set up.
                    </RuntimeEmptyState>
                ) : onboarding ? (
                    <FirstRun
                        onboarding={onboarding}
                        environments={envs}
                        repositories={settings.data?.repositories ?? []}
                        canCreate={canCreate}
                    />
                ) : (
                    <EnvironmentsTable
                        environments={environments.data ?? []}
                        repositories={settings.data?.repositories ?? []}
                        canCreate={canCreate}
                    />
                )}

                {showCells && <CellsSection />}
            </Page.Content>
        </Page.Root>
    );
};
