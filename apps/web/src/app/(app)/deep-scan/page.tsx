"use client";

import { useMemo, useState } from "react";
import { Badge } from "@components/ui/badge";
import { Page } from "@components/ui/page";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@components/ui/tabs";
import { useIssues } from "@services/issues/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    useScannedRepositories,
    useSecurityScans,
} from "@services/security-scans/hooks";
import { coverageHeadline } from "@services/security-scans/read-gaps";
import { isSecurityScanActive } from "@services/security-scans/types";
import { ArrowRight, FolderIcon } from "lucide-react";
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
import { latestCloudAccountScan } from "./_components/latest-cloud-scan";
import { LinkedServices } from "./_components/linked-services";
import { RepositoryCombobox } from "./_components/repository-combobox";
import {
    repositoryFilter,
    repositoryKey,
    repositoryOfKey,
} from "./_components/repository-filter";
import { LinkedScanSheet, ScanHistory } from "./_components/scan-history";
import { ScanStatusBanner } from "./_components/scan-status-banner";
import { SecurityOverview } from "./_components/security-overview";
import { SeveritySummary } from "./_components/severity-summary";
import { ThreatModel } from "./_components/threat-model";

const tabs = {
    overview: "Overview",
    findings: "Findings",
    dependencies: "Dependencies",
    infrastructure: "Infrastructure",
    threats: "Threat model",
    scans: "Scans",
};

// Preserve bookmarks from the analysis tabs.
function securityTab(view: string) {
    switch (view) {
        case "code":
            return "findings";
        case "supply":
            return "dependencies";
        case "cloud":
            return "infrastructure";
        default:
            return Object.hasOwn(tabs, view) ? view : "overview";
    }
}

export default function DeepScanPage() {
    const permissions = usePermissions();
    const { organizationId } = useAuth();
    const {
        data: issues,
        isLoading,
        isLoadingError: issuesError,
        isRefetchError: issuesStale,
    } = useIssues();
    const {
        data: recentScans,
        isFetched: recentFetched,
        isLoadingError: recentError,
        isRefetchError: recentStale,
    } = useSecurityScans();
    const { data: scannedRepositories } = useScannedRepositories();
    const allScans = useMemo(
        () =>
            recentScans.filter(
                (scan) => scan.organizationId === organizationId,
            ),
        [recentScans, organizationId],
    );
    useRefreshIssuesAsScansProgress(allScans, recentFetched);

    const [viewParam, setViewParam] = useQueryState("view", {
        defaultValue: "overview",
        clearOnDefault: true,
    });
    // The row a link opened, by its key: the tab scrolls to it or searches it.
    const [item, setItem] = useQueryState("item", {
        defaultValue: "",
        clearOnDefault: true,
    });
    const view = securityTab(viewParam);
    const setView = (value: string) => {
        setViewParam(value);
        // A row link belongs to the tab it opened.
        setItem(null);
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
                    ...scannedRepositories,
                    ...allScans.map((scan) => scan.repository),
                    ...allFindings.map((finding) => finding.repository),
                ],
                repositoryId,
            ),
        [scannedRepositories, allScans, allFindings, repositoryId],
    );

    // One repository's own history: the recent list holds the organization's
    // latest scans only, and other repositories push this one out of it.
    const repositoryScans = useSecurityScans(
        repositoryOfKey(selectedRepository),
    );
    const isFetched = selectedRepository
        ? repositoryScans.isFetched && !repositoryScans.isPlaceholderData
        : recentFetched;
    const scansError = selectedRepository
        ? repositoryScans.isLoadingError
        : recentError;
    // Loaded once, and the last refresh failed: what is on screen stays.
    const scansStale = selectedRepository
        ? repositoryScans.isRefetchError
        : recentStale;

    // The whole page reads one repository once it is picked: the scans
    // running on it, its open findings per severity, the list.
    const scans = useMemo(
        () =>
            selectedRepository
                ? repositoryScans.data.filter(
                      (s) =>
                          s.organizationId === organizationId &&
                          repositoryKey(s.repository) === selectedRepository,
                  )
                : allScans,
        [allScans, repositoryScans.data, selectedRepository, organizationId],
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

    const open = findings.filter((f) => f.status === "open");
    // The last code scan read only part of the code: "no findings" speaks
    // for the files it read, never for the repository.
    const codeRead = coverageHeadline(
        scans.find(
            (s) =>
                s.analyses?.includes("code") !== false &&
                ["completed", "stopped_by_budget"].includes(s.status),
        ) ?? {},
    );
    function navigate(
        value: string,
        tier: SeverityLevel | null = null,
        row: string | null = null,
    ) {
        setStatus("open");
        setSeverity(tier);
        setView(value);
        setItem(row ?? "");
    }
    const repositoryPicker = repositories.length > 0 && (
        <RepositoryCombobox
            options={repositories}
            value={selectedRepository}
            onChange={(next) => {
                setSeverity(null);
                setRepositoryId(next || null);
            }}
            placeholder="Repository"
            allLabel="All repositories"
            size="sm"
            icon={<FolderIcon />}
            className="w-full max-w-full sm:w-72"
        />
    );
    const showBanner =
        scans.some(isSecurityScanActive) ||
        scans[0]?.status === "stopped_by_budget" ||
        scans[0]?.status === "failed" ||
        // Nothing scanned yet: say so, and where to start.
        (scans.length === 0 && isFetched && !scansError);
    // Across repositories, how the last scan of one of them ended is no
    // headline for all: what to fix comes first.
    const bannerLast =
        !selectedRepository &&
        scans.length > 0 &&
        !scans.some(isSecurityScanActive);
    const banner = showBanner && (
        <ScanStatusBanner scans={scans} filtered={!!selectedRepository} />
    );
    return (
        <Page.Root>
            <Page.Header>
                <div className="flex items-center gap-2">
                    <Page.Title>Security</Page.Title>
                    <Badge>Alpha</Badge>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full">
                    {repositoryPicker}
                    <RunSecurityScanButton
                        repositoryId={repositoryOfKey(selectedRepository)?.id}
                    />
                </div>
            </Page.Header>
            <Page.Content>
                <Tabs value={view} onValueChange={setView} className="min-w-0">
                    <div className="overflow-x-auto">
                        <TabsList
                            aria-label="Security"
                            className="text-text-secondary min-w-max">
                            {Object.entries(tabs).map(([id, name]) => (
                                <TabsTrigger value={id} key={id}>
                                    {name}
                                </TabsTrigger>
                            ))}
                        </TabsList>
                    </div>
                    <TabsContent
                        key={view}
                        value={view}
                        className="min-w-0 gap-6 pt-5">
                        {scansError && (
                            <p role="alert">Could not load recent scans.</p>
                        )}
                        {(scansStale || issuesStale) && (
                            <p
                                role="alert"
                                className="text-text-secondary text-sm">
                                Could not refresh. This is what loaded last, and
                                it may be out of date.
                            </p>
                        )}
                        {view === "overview" && (
                            <>
                                {!bannerLast && banner}
                                <section className="bg-card-lv1 border-card-lv3/60 flex flex-wrap items-center justify-between gap-4 rounded-xl border p-5">
                                    <div className="flex flex-col gap-2">
                                        <h2 className="text-base font-semibold sm:text-lg">
                                            {issuesError
                                                ? "Could not load code findings"
                                                : isLoading
                                                  ? "Loading code findings…"
                                                  : open.length
                                                    ? open.length +
                                                      " open code finding" +
                                                      (open.length === 1
                                                          ? ""
                                                          : "s")
                                                    : codeRead
                                                      ? "No open code findings in the " +
                                                        codeRead
                                                      : "No open code findings"}
                                        </h2>
                                        {!issuesError && !isLoading && (
                                            <SeveritySummary
                                                findings={open}
                                                selected={null}
                                                onSelect={(tier) =>
                                                    navigate("findings", tier)
                                                }
                                            />
                                        )}
                                    </div>
                                    <button
                                        type="button"
                                        className="text-primary-light inline-flex items-center gap-2 text-sm font-medium hover:underline"
                                        onClick={() => navigate("findings")}>
                                        View findings{" "}
                                        <ArrowRight className="size-4" />
                                    </button>
                                </section>
                                {!scansError && isFetched && !issuesError && (
                                    <FixQueue
                                        scans={scans}
                                        findings={findings}
                                        navigate={navigate}
                                    />
                                )}
                                {bannerLast && banner}
                                {!scansError &&
                                    (isFetched ? (
                                        <SecurityOverview
                                            scans={scans}
                                            navigate={navigate}
                                        />
                                    ) : (
                                        <p role="status">
                                            Loading recent scans…
                                        </p>
                                    ))}
                            </>
                        )}
                        {view === "findings" && (
                            <>
                                {issuesError ? (
                                    <p role="alert">
                                        Could not load code findings.
                                    </p>
                                ) : (
                                    <FindingsList
                                        findings={findings}
                                        shown={shown}
                                        loading={isLoading}
                                        status={status}
                                        onStatusChange={(next) => {
                                            setStatus(next);
                                            setSeverity(null);
                                        }}
                                        severity={severity}
                                        filters={
                                            <SeveritySummary
                                                findings={findings.filter(
                                                    (f) =>
                                                        status === "all" ||
                                                        f.status === status,
                                                )}
                                                selected={severity}
                                                onSelect={setSeverity}
                                            />
                                        }
                                    />
                                )}
                                <LinkedServices
                                    scans={allScans}
                                    selection={selectedRepository}
                                />
                            </>
                        )}
                        {view !== "overview" &&
                            view !== "findings" &&
                            !isFetched && (
                                <p role="status">Loading recent scans…</p>
                            )}
                        {view === "dependencies" &&
                            isFetched &&
                            !scansError && (
                                <ApplicationResults
                                    scans={scans}
                                    view="supply"
                                    focus={item}
                                />
                            )}
                        {view === "infrastructure" && (
                            <>
                                <div className="bg-card-lv1 flex w-fit flex-wrap rounded-lg border p-1">
                                    {(["infrastructure", "cloud"] as const).map(
                                        (area) => (
                                            <button
                                                type="button"
                                                key={area}
                                                onClick={() => setView(area)}
                                                aria-pressed={
                                                    viewParam === area
                                                }
                                                className="text-text-secondary aria-pressed:bg-card-lv3 aria-pressed:text-text-primary rounded-md px-3 py-1.5 text-sm">
                                                {area === "cloud"
                                                    ? "Cloud environments"
                                                    : "Infrastructure as code"}
                                            </button>
                                        ),
                                    )}
                                </div>
                                {isFetched && !scansError && (
                                    <ApplicationResults
                                        key={viewParam}
                                        focus={item}
                                        scans={scans}
                                        view={
                                            viewParam === "cloud"
                                                ? "cloud"
                                                : "infrastructure"
                                        }
                                    />
                                )}
                                {viewParam === "cloud" && (
                                    <CloudAccounts
                                        scan={latestCloudAccountScan(scans)}
                                    />
                                )}
                            </>
                        )}
                        {view === "threats" && isFetched && !scansError && (
                            <ThreatModel
                                scan={
                                    selectedRepository
                                        ? scans.find((s) => s.teamId)
                                        : undefined
                                }
                                repositories={
                                    selectedRepository ? [] : repositories
                                }
                                onPick={setRepositoryId}
                            />
                        )}
                        {view === "scans" && isFetched && !scansError && (
                            <ScanHistory scans={scans} />
                        )}
                    </TabsContent>
                </Tabs>
            </Page.Content>
            <LinkedScanSheet />
            <IssueDetailsRightSheet issues={shown} />
        </Page.Root>
    );
}
