"use client";

import { useState } from "react";
import { RuntimeDisclosure } from "@components/runtime/disclosure";
import {
    RuntimeEmptyState,
    RuntimeErrorState,
} from "@components/runtime/empty-state";
import { RuntimeSection } from "@components/runtime/section";
import { Button } from "@components/ui/button";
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
import { toast } from "@components/ui/toaster/use-toast";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    getRuntimeUsageCsv,
    type RuntimeUsageQuery,
} from "@services/runtime/api";
import type { RuntimeUsageReport } from "@services/runtime/contracts";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import { suiteUsageLines } from "@services/runtime/model/suite";
import {
    consumerLabel,
    formatUnitMinutes,
    formatUsageMinutes,
    formatUsageUsd,
    usageMonthOptions,
} from "@services/runtime/model/usage-report";
import {
    useRuntimeEnvironments,
    useRuntimeSettings,
    useRuntimeUsageReport,
} from "@services/runtime/queries";
import { DownloadIcon } from "lucide-react";

import { MachineUsageDashboard } from "./machine-usage-dashboard";
import { MachineUsageFilters } from "./machine-usage-filters";

const download = (filename: string, text: string) => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    anchor.click();
    URL.revokeObjectURL(url);
};

const ExportButton = ({ query }: { query: RuntimeUsageQuery }) => {
    const [pending, setPending] = useState(false);
    return (
        <Button
            size="md"
            variant="secondary"
            leftIcon={<DownloadIcon />}
            loading={pending}
            onClick={async () => {
                setPending(true);
                try {
                    const { filename, text } = await getRuntimeUsageCsv(query);
                    download(filename, text);
                } catch (error) {
                    toast({
                        variant: "danger",
                        title: "Couldn't export the usage",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                            403: "Only the owner of the organization can export usage.",
                        }),
                    });
                } finally {
                    setPending(false);
                }
            }}>
            Export CSV
        </Button>
    );
};

const MachineTime = ({ report }: { report: RuntimeUsageReport }) => (
    <RuntimeSection
        title="Machine time"
        description="Memory and vCPU held by your machines, by what they served. Build time is from asking for a machine until it was ready.">
        {!report.machine.byConsumer.length ? (
            <p className="text-text-secondary text-sm">
                No machine ran this month.
            </p>
        ) : (
            <TableContainer>
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead>For</TableHead>
                            <TableHead>Machines</TableHead>
                            <TableHead>Memory</TableHead>
                            <TableHead>vCPU</TableHead>
                            <TableHead>Build time</TableHead>
                            <TableHead>Estimate</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {report.machine.byConsumer.map((g) => (
                            <TableRow key={`${g.consumer}-${g.side}`}>
                                <TableCell className="font-medium">
                                    {consumerLabel(g.consumer, g.side)}
                                </TableCell>
                                <TableCell className="font-mono text-xs">
                                    {g.claims}
                                </TableCell>
                                <TableCell className="font-mono text-xs">
                                    {formatUnitMinutes(g.gbMinutes, "GB·min")}
                                </TableCell>
                                <TableCell className="font-mono text-xs">
                                    {formatUnitMinutes(
                                        g.vcpuMinutes,
                                        "vCPU·min",
                                    )}
                                </TableCell>
                                <TableCell className="font-mono text-xs">
                                    {formatUsageMinutes(g.buildMinutes)}
                                </TableCell>
                                <TableCell className="font-mono text-xs">
                                    {formatUsageUsd(g.hostUsd)}
                                </TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </TableContainer>
        )}
    </RuntimeSection>
);

const SuiteUsage = ({ report }: { report: RuntimeUsageReport }) => {
    if (!report.suite || report.suite.lines.length === 0) return null;
    const view = suiteUsageLines(report.suite);
    const max = Math.max(1, ...view.rows.map((r) => r.minutesValue ?? 0));
    return (
        <RuntimeSection
            title="e2e suite"
            description={
                view.totalMinutes === undefined
                    ? "Runs of the repository's own e2e suite this month."
                    : `${view.totalMinutes.toLocaleString("en-US")} machine minutes this month: the time the suite's hosts were held, by kind of run.`
            }>
            <TableContainer>
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead>Kind</TableHead>
                            <TableHead>What it is</TableHead>
                            <TableHead>Runs</TableHead>
                            <TableHead>Minutes</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {view.rows.map((r) => (
                            <TableRow key={r.kind}>
                                <TableCell className="font-medium">
                                    {r.label}
                                </TableCell>
                                <TableCell>{r.what}</TableCell>
                                <TableCell className="font-mono text-xs">
                                    {r.runs}
                                </TableCell>
                                <TableCell className="font-mono text-xs">
                                    <span className="flex items-center gap-3">
                                        <span
                                            aria-hidden
                                            className="bg-card-lv2 hidden h-1.5 w-32 overflow-hidden rounded-full sm:block">
                                            <span
                                                className="bg-primary-light block h-full rounded-full"
                                                style={{
                                                    width: `${Math.round(((r.minutesValue ?? 0) / max) * 100)}%`,
                                                }}
                                            />
                                        </span>
                                        {r.minutes}
                                    </span>
                                </TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </TableContainer>
            {view.saved && (
                <p className="text-text-secondary text-sm">{view.saved}</p>
            )}
            {view.caveat && (
                <p className="text-text-tertiary text-xs">{view.caveat}</p>
            )}
        </RuntimeSection>
    );
};

/**
 * Monthly machine usage and its PR breakdown, with filters and CSV export.
 */
export const RuntimeUsageContent = () => {
    // GET /runtime/settings/usage is the org owner's (checkRole OWNER), the same people as Manage on RuntimeEnvironment.
    const isOwner = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );
    const months = usageMonthOptions();
    const [query, setQuery] = useState<RuntimeUsageQuery>({
        month: months[0].value,
    });
    const settings = useRuntimeSettings(isOwner);
    const environments = useRuntimeEnvironments();
    const report = useRuntimeUsageReport(query, isOwner);

    return (
        <div className="flex flex-col gap-6">
            {!isOwner ? (
                <RuntimeEmptyState title="Usage is for the organization's owner">
                    Ask the owner of your organization for the Kody Runtime
                    usage report.
                </RuntimeEmptyState>
            ) : (
                <>
                    <MachineUsageFilters
                        query={query}
                        months={months}
                        repositories={(settings.data?.repositories ?? []).map(
                            (repository) => ({
                                value: repository.repositoryId,
                                label:
                                    repository.repositoryName ??
                                    repository.repositoryId,
                            }),
                        )}
                        environments={(environments.data ?? []).map(
                            (environment) => ({
                                value: environment.environmentId,
                                label:
                                    environment.repositoryName ??
                                    environment.environmentId,
                            }),
                        )}
                        onChange={setQuery}>
                        <ExportButton query={query} />
                    </MachineUsageFilters>
                    {report.isLoading ? (
                        <Skeleton className="h-64 w-full" />
                    ) : report.isError || !report.data ? (
                        <RuntimeErrorState
                            what="the usage report"
                            error={report.error}
                            onRetry={() => report.refetch()}
                        />
                    ) : (
                        <>
                            <MachineUsageDashboard report={report.data} />
                            <RuntimeDisclosure title="Machine usage details">
                                <MachineTime report={report.data} />
                                <SuiteUsage report={report.data} />
                            </RuntimeDisclosure>
                        </>
                    )}
                </>
            )}
        </div>
    );
};
