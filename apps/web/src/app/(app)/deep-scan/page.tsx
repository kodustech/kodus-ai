"use client";

import { useMemo } from "react";
import { Badge } from "@components/ui/badge";
import { ErrorCard } from "@components/ui/error-card";
import { Page } from "@components/ui/page";
import { Skeleton } from "@components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@components/ui/tabs";
import { isCloudTarget } from "@libs/security-scan/domain/cloud-target";
import { useIssues } from "@services/issues/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    useScannedRepositories,
    useSecurityScans,
} from "@services/security-scans/hooks";
import { isSecurityScanActive } from "@services/security-scans/types";
import { FolderIcon } from "lucide-react";
import { useQueryState } from "nuqs";
import { useAuth } from "src/core/providers/auth.provider";
import { usePermissions } from "src/core/providers/permissions.provider";
import { hasPermission } from "src/core/utils/permission-map";
import { safeArray } from "src/core/utils/safe-array";

import { IssueDetailsRightSheet } from "../issues/_components/issue-details-right-sheet";
import { RunSecurityScanButton } from "../issues/_components/security-scan/run-security-scan-dialog";
import { useRefreshIssuesAsScansProgress } from "../issues/_components/security-scan/use-refresh-issues-as-scans-progress";
import { RepositoryCombobox } from "./_components/repository-combobox";
import {
    repositoryFilter,
    repositoryKey,
    repositoryOfKey,
} from "./_components/repository-filter";
import { LinkedScanSheet } from "./_components/scan-history";
import { ScanStatusBanner } from "./_components/scan-status-banner";
import {
    SecurityCoverage,
    type CoverageArea,
} from "./_components/security-coverage";
import { SecurityIssues } from "./_components/security-issues";
import { SecuritySetup } from "./_components/security-setup";

const tabs = { issues: "Issues", coverage: "Coverage", setup: "Setup" };

/** The tab a link opens, and the area of Coverage. Older links keep working. */
function securityView(view: string): {
    tab: keyof typeof tabs;
    area?: CoverageArea;
} {
    switch (view) {
        case "coverage":
        case "scans":
            return { tab: "coverage" };
        case "supply":
            return { tab: "coverage", area: "dependencies" };
        case "dependencies":
        case "infrastructure":
        case "cloud":
            return { tab: "coverage", area: view };
        case "setup":
        case "threats":
            return { tab: "setup" };
        default:
            return { tab: "issues" };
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
        refetch: refetchIssues,
    } = useIssues();
    const {
        data: recentScans,
        isFetched: recentFetched,
        isLoadingError: recentError,
        isRefetchError: recentStale,
        refetch: refetchRecent,
    } = useSecurityScans();
    const { data: scannedRepositories, isFetched: repositoriesFetched } =
        useScannedRepositories();
    const allScans = useMemo(
        () =>
            recentScans.filter(
                (scan) => scan.organizationId === organizationId,
            ),
        [recentScans, organizationId],
    );
    useRefreshIssuesAsScansProgress(allScans, recentFetched);

    const [viewParam, setViewParam] = useQueryState("view", {
        defaultValue: "issues",
        clearOnDefault: true,
    });
    // The row a link opened, by its key: the tab scrolls to it or searches it.
    const [item, setItem] = useQueryState("item", {
        defaultValue: "",
        clearOnDefault: true,
    });
    const { tab, area } = securityView(viewParam);
    const setView = (value: string) => {
        setViewParam(value);
        // A row link belongs to the tab it opened.
        setItem(null);
    };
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
        ? repositoryScans.isFetched &&
          !repositoryScans.isPlaceholderData &&
          // A link with the bare id matches no scan until the list says whose
          // it is: until then it is loading, never "not scanned yet".
          repositoriesFetched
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

    const navigate = (view: string, _tier?: null, row?: string) => {
        setViewParam(view);
        setItem(row ?? null);
    };
    const repositoryPicker = repositories.length > 0 && (
        <RepositoryCombobox
            options={repositories}
            value={selectedRepository}
            onChange={(next) => {
                setRepositoryId(next || null);
                // The open row belongs to the repository it was opened in.
                setItem(null);
            }}
            placeholder="Repository"
            allLabel="All repositories"
            size="sm"
            icon={<FolderIcon />}
            className="w-full max-w-full sm:w-72"
        />
    );
    const running = scans.some(isSecurityScanActive);
    const neverScanned = scans.length === 0 && isFetched && !scansError;
    const picked = repositories.find((r) => r.id === selectedRepository);
    // The team's cloud accounts are listed beside the repositories, and are
    // none: the settings of a repository do not apply to them.
    const target = repositoryOfKey(selectedRepository);
    const cloud = isCloudTarget(target);
    const pickedId = cloud ? undefined : target?.id;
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
                        repositoryId={pickedId}
                        cloud={cloud}
                        onStarted={(scan) => {
                            // Show the scan just started, not another
                            // repository's page.
                            if (selectedRepository)
                                setRepositoryId(repositoryKey(scan.repository));
                        }}
                    />
                </div>
            </Page.Header>
            <Page.Content>
                <Tabs value={tab} onValueChange={setView} className="min-w-0">
                    <TabsList
                        aria-label="Security"
                        className="text-text-secondary">
                        {Object.entries(tabs).map(([id, name]) => (
                            <TabsTrigger value={id} key={id}>
                                {name}
                            </TabsTrigger>
                        ))}
                    </TabsList>
                    <TabsContent
                        key={tab}
                        value={tab}
                        className="min-w-0 gap-5 pt-5">
                        {scansError && (
                            <ErrorCard
                                role="alert"
                                message="We couldn’t load the recent scans."
                                onRetry={() =>
                                    void (selectedRepository
                                        ? repositoryScans.refetch()
                                        : refetchRecent())
                                }
                            />
                        )}
                        {(scansStale || issuesStale) && (
                            <p
                                role="alert"
                                className="text-text-secondary text-sm">
                                Could not refresh. This is what loaded last, and
                                it may be out of date.
                            </p>
                        )}
                        {tab !== "setup" && (running || neverScanned) && (
                            <ScanStatusBanner
                                scans={scans}
                                filtered={!!selectedRepository}
                            />
                        )}
                        {tab === "issues" &&
                            (issuesError ? (
                                <ErrorCard
                                    role="alert"
                                    message="We couldn’t load the issues."
                                    onRetry={() => void refetchIssues()}
                                />
                            ) : (
                                !(neverScanned && !findings.length) && (
                                    <SecurityIssues
                                        scans={scans}
                                        findings={findings}
                                        loading={isLoading || !isFetched}
                                        showRepository={!selectedRepository}
                                        onCoverage={(view, row) =>
                                            navigate(
                                                view ?? "coverage",
                                                null,
                                                row,
                                            )
                                        }
                                    />
                                )
                            ))}
                        {tab !== "issues" && !isFetched && (
                            <div role="status" aria-label="Loading">
                                <Skeleton className="h-32 rounded-xl" />
                            </div>
                        )}
                        {tab === "coverage" &&
                            isFetched &&
                            !scansError &&
                            !neverScanned && (
                                <SecurityCoverage
                                    scans={scans}
                                    allScans={allScans}
                                    findings={findings}
                                    repository={selectedRepository}
                                    area={area}
                                    focus={item}
                                    navigate={navigate}
                                />
                            )}
                        {tab === "setup" && isFetched && !scansError && (
                            <SecuritySetup
                                cloud={cloud}
                                repository={
                                    picked && pickedId
                                        ? {
                                              id: pickedId,
                                              fullName: picked.fullName,
                                          }
                                        : undefined
                                }
                                scan={
                                    pickedId
                                        ? scans.find((s) => s.teamId)
                                        : undefined
                                }
                                repositories={repositories.filter(
                                    (r) =>
                                        !isCloudTarget(repositoryOfKey(r.id)),
                                )}
                                onPick={setRepositoryId}
                            />
                        )}
                    </TabsContent>
                </Tabs>
            </Page.Content>
            <LinkedScanSheet />
            {tab !== "issues" && <IssueDetailsRightSheet issues={findings} />}
        </Page.Root>
    );
}
