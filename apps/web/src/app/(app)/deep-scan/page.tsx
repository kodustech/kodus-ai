"use client";

import { useMemo, useState } from "react";
import { Badge } from "@components/ui/badge";
import { Page } from "@components/ui/page";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@components/ui/tabs";
import { useIssues } from "@services/issues/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { useSecurityScans } from "@services/security-scans/hooks";
import { analysisNames, type Analysis } from "@services/security-scans/types";
import { FolderIcon } from "lucide-react";
import { useQueryState } from "nuqs";
import { useAuth } from "src/core/providers/auth.provider";
import { usePermissions } from "src/core/providers/permissions.provider";
import type { SeverityLevel } from "src/core/types";
import { hasPermission } from "src/core/utils/permission-map";
import { safeArray } from "src/core/utils/safe-array";

import { IssueDetailsRightSheet } from "../issues/_components/issue-details-right-sheet";
import { RunSecurityScanButton } from "../issues/_components/security-scan/run-security-scan-dialog";
import { useRefreshIssuesAsScansProgress } from "../issues/_components/security-scan/use-refresh-issues-as-scans-progress";
import { ApplicationResults } from "./_components/application-context";
import { CloudAccounts } from "./_components/cloud-accounts";
import {
    FindingsList,
    selectShownFindings,
    type FindingsStatusFilter,
} from "./_components/findings-list";
import { FixQueue } from "./_components/fix-queue";
import { InstructionReview } from "./_components/instruction-review";
import { LinkedContractFindings } from "./_components/linked-contract-findings";
import { RepositoryCombobox } from "./_components/repository-combobox";
import {
    repositoryFilter,
    repositoryKey,
} from "./_components/repository-filter";
import { ScanHistoryButton } from "./_components/scan-history";
import { ScanStatusBanner } from "./_components/scan-status-banner";
import { SchedulesButton } from "./_components/schedules-dialog";
import { SeveritySummary } from "./_components/severity-summary";

/**
 * Deep scan: scan a whole repository for vulnerabilities and work through
 * what it found. Read top to bottom: where scanning stands, how much is open
 * at each severity, the findings themselves; every scan run opens from the
 * header.
 */
export default function DeepScanPage() {
    const permissions = usePermissions();
    const { organizationId } = useAuth();
    const { data: issues, isLoading } = useIssues();
    const { data: recentScans, isFetched } = useSecurityScans();
    const allScans = useMemo(
        () =>
            recentScans.filter(
                (scan) => scan.organizationId === organizationId,
            ),
        [recentScans, organizationId],
    );
    useRefreshIssuesAsScansProgress(allScans, isFetched);

    const [viewParam, setViewParam] = useQueryState("view", {
        defaultValue: "overview",
        clearOnDefault: true,
    });
    const view: Analysis | "overview" = (
        ["overview", ...Object.keys(analysisNames)] as string[]
    ).includes(viewParam)
        ? (viewParam as Analysis | "overview")
        : "overview";
    const setView = (value: Analysis | "overview") => {
        setViewParam(value).catch(() => undefined);
    };
    const [status, setStatus] = useState<FindingsStatusFilter>("open");
    const [severity, setSeverity] = useState<SeverityLevel | null>(null);

    const [repositoryId, setRepositoryId] = useQueryState("repository", {
        defaultValue: "",
        clearOnDefault: true,
    });

    const allFindings = useMemo(
        () =>
            safeArray(issues).filter(
                (issue) =>
                    issue.source === "security_scan" &&
                    hasPermission({
                        permissions,
                        organizationId: organizationId!,
                        action: Action.Read,
                        resource: ResourceType.Issues,
                        repoId: issue.repository.id,
                    }),
            ),
        [issues, permissions, organizationId],
    );

    // Every repository a scan ran on or a finding is in, so two scans of
    // different repositories can be told apart.
    const { options: repositories, value: selectedRepository } = useMemo(
        () =>
            repositoryFilter(
                [
                    ...allScans.map((scan) => scan.repository),
                    ...allFindings.map((finding) => finding.repository),
                    ...allScans.flatMap(
                        (scan) =>
                            scan.contractReport?.findings.flatMap((finding) =>
                                [
                                    finding.publisher.repository,
                                    finding.subscriber.repository,
                                ].map((r) => ({ ...r, name: r.fullName })),
                            ) ?? [],
                    ),
                ],
                repositoryId,
            ),
        [allScans, allFindings, repositoryId],
    );

    // The whole page reads one repository once it is picked: the scans
    // running on it, its open findings per severity, the list.
    const scans = useMemo(
        () =>
            selectedRepository
                ? allScans.filter(
                      (s) => repositoryKey(s.repository) === selectedRepository,
                  )
                : allScans,
        [allScans, selectedRepository],
    );
    const findings = useMemo(
        () =>
            selectedRepository
                ? allFindings.filter(
                      (f) => repositoryKey(f.repository) === selectedRepository,
                  )
                : allFindings,
        [allFindings, selectedRepository],
    );

    // The list and the issue sheet's next/previous walk the same findings,
    // in the same order.
    const shown = useMemo(
        () => selectShownFindings(findings, status, severity),
        [findings, status, severity],
    );

    const showCode =
        view === "code" ||
        (view === "overview" &&
            (findings.length > 0 ||
                !scans.length ||
                scans.some(
                    (scan) => scan.analyses?.includes("code") !== false,
                )));
    const repositoryPicker = repositories.length > 0 && (
        <RepositoryCombobox
            options={repositories}
            value={selectedRepository}
            onChange={(next) => setRepositoryId(next || null)}
            placeholder="Repository"
            allLabel="All repositories"
            size="sm"
            icon={<FolderIcon />}
            className="w-72 max-w-full"
        />
    );
    return (
        <Page.Root>
            <Page.Header>
                <div className="flex flex-col gap-1">
                    <div className="flex items-center gap-2">
                        <Page.Title>Deep scan</Page.Title>
                        <Badge>Alpha</Badge>
                    </div>
                    <p className="text-text-secondary text-sm">
                        Review AI findings and evidence across your
                        repositories.
                    </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <ScanHistoryButton scans={allScans} />
                    <SchedulesButton />
                    <RunSecurityScanButton history={allScans} />
                </div>
            </Page.Header>

            <Page.Content>
                <Tabs
                    value={view}
                    onValueChange={(value) => setView(value as typeof view)}
                    className="min-w-0">
                    <div className="overflow-x-auto">
                        <TabsList
                            aria-label="Analysis"
                            className="text-text-secondary min-w-max">
                            {Object.entries({
                                overview: "Overview",
                                ...analysisNames,
                            }).map(([id, name]) => (
                                <TabsTrigger value={id} key={id}>
                                    {name}
                                </TabsTrigger>
                            ))}
                        </TabsList>
                    </div>
                    <TabsContent
                        key={view}
                        value={view}
                        className="min-w-0 gap-5 pt-5">
                        {view === "overview" && (
                            <ScanStatusBanner
                                scans={scans}
                                filtered={!!repositoryId}
                            />
                        )}
                        {view === "overview" && scans[0] && (
                            <InstructionReview scan={scans[0]} />
                        )}
                        {view === "overview" && (
                            <FixQueue scans={scans} findings={findings} />
                        )}
                        {!showCode && repositoryPicker}
                        {showCode && (
                            <>
                                <SeveritySummary
                                    findings={findings}
                                    selected={severity}
                                    onSelect={(next) => {
                                        setSeverity(next);
                                        if (next) setStatus("open");
                                    }}
                                />

                                <FindingsList
                                    repositoryFilter={repositoryPicker}
                                    findings={findings}
                                    shown={shown}
                                    loading={isLoading}
                                    status={status}
                                    onStatusChange={setStatus}
                                    severity={severity}
                                />
                                <LinkedContractFindings
                                    scans={allScans}
                                    selection={selectedRepository}
                                />
                            </>
                        )}
                        {view === "cloud" && (
                            <CloudAccounts
                                scan={scans.find(
                                    (s) =>
                                        s.analyses?.includes("cloud") &&
                                        s.status === "completed",
                                )}
                            />
                        )}
                        {view !== "code" && (
                            <ApplicationResults
                                key={view}
                                scans={scans}
                                view={view}
                                hideEmpty={view === "cloud"}
                            />
                        )}
                    </TabsContent>
                </Tabs>
            </Page.Content>

            <IssueDetailsRightSheet issues={shown} />
        </Page.Root>
    );
}
