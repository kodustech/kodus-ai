"use client";

import { useMemo, useState } from "react";
import { Badge } from "@components/ui/badge";
import { Page } from "@components/ui/page";
import { useIssues } from "@services/issues/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { useSecurityScans } from "@services/security-scans/hooks";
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
import {
    FindingsList,
    selectShownFindings,
    type FindingsStatusFilter,
} from "./_components/findings-list";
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

    return (
        <Page.Root>
            <Page.Header>
                <div className="flex flex-col gap-1">
                    <div className="flex items-center gap-2">
                        <Page.Title>Deep scan</Page.Title>
                        <Badge>Alpha</Badge>
                    </div>
                    <p className="text-text-secondary max-w-2xl text-sm">
                        Finds broken access control, injection, XSS, SSRF, data
                        exposure, leaked secrets and unsafe settings in a
                        repository&apos;s default branch, with your
                        organization&apos;s model, within a spend limit if you
                        set one.
                    </p>
                    <p className="text-text-tertiary max-w-2xl text-xs">
                        Deep scan is an experimental alpha, free on every plan
                        while it is: it changes often, and some findings will
                        not be exploitable. Check each before acting on it.
                    </p>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                    <ScanHistoryButton scans={allScans} />
                    <SchedulesButton />
                    <RunSecurityScanButton />
                </div>
            </Page.Header>

            <Page.Content>
                <ScanStatusBanner scans={scans} filtered={!!repositoryId} />

                <SeveritySummary
                    findings={findings}
                    selected={severity}
                    onSelect={(next) => {
                        setSeverity(next);
                        if (next) setStatus("open");
                    }}
                />

                <FindingsList
                    repositoryFilter={
                        repositories.length > 0 && (
                            <RepositoryCombobox
                                options={repositories}
                                value={selectedRepository}
                                onChange={(next) =>
                                    setRepositoryId(next || null)
                                }
                                placeholder="Repository"
                                allLabel="All repositories"
                                size="sm"
                                icon={<FolderIcon />}
                                className="w-72 max-w-full"
                            />
                        )
                    }
                    findings={findings}
                    shown={shown}
                    loading={isLoading}
                    status={status}
                    onStatusChange={setStatus}
                    severity={severity}
                />
                <ApplicationResults scans={scans} />
                <LinkedContractFindings
                    scans={allScans}
                    selection={selectedRepository}
                />
            </Page.Content>

            <IssueDetailsRightSheet issues={shown} />
        </Page.Root>
    );
}
